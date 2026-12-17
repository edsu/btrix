/**
 * Owns the tailers and the poll loop, and decides when a crawl has finished.
 *
 * Knows nothing about pi, and nothing about where the store is: callers hand it
 * a target, because each crawl attempt reads from its own run directory.
 */

import { type RunningCrawl, runningCrawls } from "./engine.ts";
import { CrawlTailer, type CrawlStats } from "./stats.ts";

/** A crawl to watch: which collection, in which directory. */
export interface WatchTarget {
  /** Config name, as the user says it and as the container reports it. */
  config: string;
  /** Collection name from the config, which need not match. */
  collection: string;
  /** Directory holding `collections/` — a run dir, or a legacy working dir. */
  root: string;
}

export interface MonitorOptions {
  intervalMs?: number;
  onTick?: (stats: CrawlStats, target: WatchTarget) => void;
  /** Called once when a crawl we saw running reaches a terminal state. */
  onComplete?: (stats: CrawlStats, target: WatchTarget) => void | Promise<void>;
  /** Whether a config's container is up. Defaults to asking the engine; tests substitute it. */
  isCrawlRunning?: (config: string) => Promise<boolean | undefined>;
  /** The crawler containers up now, for `adoptRunning` without a list. Defaults to asking the engine. */
  runningCrawls?: () => Promise<RunningCrawl[]>;
}

interface Entry {
  target: WatchTarget;
  tailer: CrawlTailer;
  /** Whether we have observed this crawl alive. Guards against announcing
   *  "finished" for something that was already done when we started up. */
  sawLive: boolean;
  /** Consecutive ticks that positively observed no container. */
  absent: number;
  settled: boolean;
  /** The most recent tick's reading, for callers that must not provoke one. */
  last?: CrawlStats;
}

const TERMINAL = new Set<CrawlStats["state"]>(["done", "stopped", "resumable"]);

/**
 * How many consecutive ticks must agree the container has gone before a crawl
 * is treated as finished.
 *
 * Settling is irreversible: `onComplete` renames the collection directory out
 * of the run directory. One `docker ps` that timed out under load, during
 * `post-crawl` and before the WACZ exists, would otherwise move the files out
 * from under a crawler that is still writing them.
 */
const ABSENT_TICKS = 3;

export class CrawlMonitor {
  private readonly intervalMs: number;
  private readonly entries = new Map<string, Entry>();
  /**
   * Crawls asked to stop whose container has not yet gone. Kept apart from the
   * entries so a request made before the crawl is watched is not lost.
   */
  private readonly stopRequested = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private opts: MonitorOptions;

  constructor(opts: MonitorOptions = {}) {
    this.opts = opts;
    this.intervalMs = opts.intervalMs ?? 1_000;
  }

  /**
   * Begin (or resume) tailing. Idempotent per config name.
   *
   * Callers that merely want a reading should use `stats()`: watching a crawl
   * that has already finished puts it back on screen as though it were live.
   */
  watch(target: WatchTarget): void {
    const existing = this.entries.get(target.config);
    if (existing && existing.target.root === target.root) {
      existing.settled = false;
      existing.absent = 0;
    } else {
      this.entries.set(target.config, {
        target,
        tailer: this.tailer(target),
        sawLive: false,
        absent: 0,
        settled: false,
      });
    }
    this.start();
  }

  private tailer(target: WatchTarget): CrawlTailer {
    return new CrawlTailer(target.collection, target.root, target.config, this.opts.isCrawlRunning);
  }

  /** Note that a stop signal has been sent, so the widget can say so. */
  requestStop(config: string): void {
    this.stopRequested.add(config);
  }

  /** Take back a request whose signal turned out not to reach anything. */
  clearStop(config: string): void {
    this.stopRequested.delete(config);
  }

  isStopping(config: string): boolean {
    return this.stopRequested.has(config);
  }

  unwatch(config: string): void {
    this.entries.delete(config);
    this.stopRequested.delete(config);
    if (this.entries.size === 0) this.stop();
  }

  /**
   * Whether a crawl in `root` has been seen running and has not yet settled:
   * its container may be gone, but `onComplete` has yet to run or finish.
   * An entry never seen live is not counted; it will never settle.
   */
  finishing(root: string): boolean {
    return [...this.entries.values()].some((e) => e.target.root === root && e.sawLive);
  }

  watched(): WatchTarget[] {
    return [...this.entries.values()].map((e) => e.target);
  }

  /**
   * The last reading the poll loop took, or undefined before the first tick.
   *
   * For callers reacting to a keypress. `stats()` on a watched crawl runs the
   * tailer again -- a `docker ps` and a `du` per crawl, and a second pass over
   * the log bytes that races the tick's own `ingest()` outside its `ticking`
   * guard, double-counting into cumulative facts like `warnings`. Nothing that
   * only wants to know what is on screen should pay that.
   */
  lastStats(target: WatchTarget): CrawlStats | undefined {
    const existing = this.entries.get(target.config);
    return existing && existing.target.root === target.root ? existing.last : undefined;
  }

  /** One-shot reading, without starting the poll loop. */
  async stats(target: WatchTarget): Promise<CrawlStats> {
    const existing = this.entries.get(target.config);
    if (existing && existing.target.root === target.root) return existing.tailer.read();
    return this.tailer(target).read();
  }

  /**
   * Adopt crawler containers already running, using a caller-supplied
   * resolver since only the caller knows where the store is.
   *
   * `crawls` lets a caller that has already asked the engine hand the answer
   * over instead of provoking a second `ps`. Startup does: it needs the same
   * list to decide which finished runs the promotion sweep may touch, and on
   * a cold or loaded Docker a single `ps` is seconds rather than milliseconds.
   */
  async adoptRunning(
    resolve: (config: string) => WatchTarget | undefined,
    crawls?: readonly RunningCrawl[],
  ): Promise<WatchTarget[]> {
    const adopted: WatchTarget[] = [];
    for (const { config } of crawls ?? (await (this.opts.runningCrawls ?? runningCrawls)())) {
      if (!config) continue;
      const target = resolve(config);
      if (!target) continue;
      this.watch(target);
      adopted.push(target);
    }
    return adopted;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    // Do not hold the process open on our account.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.stop();
    this.entries.clear();
  }

  /** Poll every watched crawl once. Overlapping ticks are skipped, since a
   *  `du` over a large archive can outlast the interval. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const [name, e] of [...this.entries]) {
        if (e.settled) continue;
        let stats: CrawlStats;
        try {
          stats = await e.tailer.read();
        } catch {
          continue;
        }
        if (this.stopRequested.has(name)) stats.stopping = true;
        e.last = stats;
        if (!TERMINAL.has(stats.state) || stats.containerRunning) e.sawLive = true;
        this.opts.onTick?.(stats, e.target);

        // Only an observation we actually made counts towards settling. A tick
        // where the engine could not be asked says nothing about the crawl.
        if (stats.containerRunning || !stats.containerKnown) e.absent = 0;
        else e.absent += 1;

        if (e.sawLive && TERMINAL.has(stats.state) && e.absent >= ABSENT_TICKS) {
          e.settled = true;
          await this.opts.onComplete?.(stats, e.target);
          // Stop polling it. A finished crawl left in the loop keeps getting
          // repainted, which is how a completed crawl ended up sitting in the
          // widget looking active. Unless it was watched again while
          // onComplete ran -- a resume launched straight after the stop
          // either replaced the entry or un-settled it, and that crawl is live.
          if (this.entries.get(name) === e && e.settled) {
            this.entries.delete(name);
            this.stopRequested.delete(name);
            if (this.entries.size === 0) this.stop();
          }
        }
      }
    } finally {
      this.ticking = false;
    }
  }
}
