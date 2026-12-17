/**
 * Incremental log tailer and the derived numbers that come out of it.
 *
 * The old plugin's progress.sh printed a *snapshot*: it re-read every log file
 * from the top on each call and had no history, so the rules that mattered most
 * ("flat page count but growing bytes means an asset is downloading, not a
 * stall") were left to the model to work out by diffing against a reading from
 * two minutes ago. Holding a byte offset plus a small ring buffer makes those
 * derivatives computable, and cheap enough to poll once a second.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { readConfig } from "./config.ts";
import { isCrawlRunning } from "./engine.ts";
import { promotedArchive } from "./outcome.ts";
import { resumePoint, UNRESUMABLE_REASONS } from "./resume.ts";
import { type CrawlPhase, emptyFacts, foldLine, type LogFacts, type PendingPage } from "./log.ts";
import { dirSize, fileSize, freeSpace } from "./sizes.ts";

/** One observation, kept in the ring buffer to derive rates from. */
export interface CrawlSample {
  t: number;
  crawled: number;
  total: number;
  bytes: number;
}

export type CrawlState =
  | "no-stats" // nothing in the logs yet
  | "crawling"
  | "post-crawl" // finished fetching, merging CDX
  | "generating-wacz"
  | "done" // WACZ on disk
  | "stopped" // no container, and no WACZ (died or was killed) or a limit it cannot resume past
  | "resumable"; // no container, and a saved crawl state with work left in it

export interface CrawlStats {
  /** Collection name — the directory the crawler writes into. */
  name: string;
  /** Config that produced it. Shown when it differs from the collection. */
  config?: string;
  state: CrawlState;
  phase: CrawlPhase;
  containerRunning: boolean;
  /** Whether the engine could be asked. False means `containerRunning: false`
   *  is an absence of evidence, not evidence of absence. */
  containerKnown: boolean;

  crawled: number;
  total: number;
  failed: number;
  excluded: number;
  rateLimited: number;
  pageLimit?: number;
  limitHit: boolean;
  /** Which of the crawler's own limits ended the run, from its interrupt reason. */
  stoppedBy?: "size-limit" | "failed-limit";
  /**
   * The crawler is winding down after an interrupt: its container is up and
   * its current run logged "Crawler interrupted". Read from the log so it
   * survives a btrix restart; the monitor also sets it from a stop it sent.
   */
  stopping?: boolean;
  warnings: number;
  errors: number;
  lastProblem?: string;
  pending: PendingPage[];
  version?: string;
  /**
   * Port the live screencast is served on, when this run enabled one.
   *
   * Undefined means there is nothing to watch, which is not the same as "the
   * default port": a config without `screencastPort` gets no screencast at
   * all, and offering a link to one would send people to a dead port.
   */
  screencastPort?: number;

  bytes: { archive?: number; profile?: number; wacz?: number };
  free?: number;
  waczPath?: string;

  // Derivatives — not expressible in a single snapshot.
  pagesPerMin?: number;
  bytesPerMin?: number;
  /** ms since a page last completed, from the crawler's own timestamps. */
  sinceLastPage?: number;
  /** `total` grew inside the sample window, so percent can still fall. */
  discovering: boolean;
  /** ms until free space runs out at the current write rate. */
  diskFullIn?: number;
  /** ms of history the rates are based on; small windows are unreliable. */
  windowMs: number;
}

/**
 * Where a screencast on `port` can be watched.
 *
 * Loopback, matching what run.sh publishes: a crawl running with a profile
 * shows logged-in pages, so this is not something to offer on a routable
 * address. Shared so the widget's link and `/screencast` cannot disagree.
 */
export function screencastUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

const MAX_SAMPLES = 60;
const SIZE_REFRESH_MS = 5_000;

export class CrawlTailer {
  readonly name: string;
  readonly config?: string;
  private readonly root: string;
  private readonly dir: string;
  private readonly facts: LogFacts = emptyFacts();
  private readonly offsets = new Map<string, number>();
  private readonly remainders = new Map<string, string>();
  private readonly samples: CrawlSample[] = [];
  private sizes: { archive?: number; profile?: number; wacz?: number; free?: number; at: number } = { at: 0 };
  /** Resolved once and memoized; `undefined` inside means "not looked up yet". */
  private screencast: { port?: number } | undefined;
  /** Asks the engine whether the crawl's container is up. Tests substitute it. */
  private readonly isRunning: (config: string) => Promise<boolean | undefined>;

  /**
   * `root` is whatever directory holds `collections/` — a run directory under
   * the store, or a legacy/hand-run working directory.
   */
  constructor(
    name: string,
    root: string = process.cwd(),
    config?: string,
    isRunning: (config: string) => Promise<boolean | undefined> = isCrawlRunning,
  ) {
    this.name = name;
    this.config = config;
    this.root = root;
    this.isRunning = isRunning;
    this.dir = path.join(root, "collections", name);
  }

  /**
   * The screencast port this run was started with, from the copy of the config
   * that `prepareRun` left in the run directory.
   *
   * That copy rather than the live one in the store: the config may have been
   * edited since, and the port that matters is the one the running crawler was
   * given. Read once and memoized, since a run's own copy cannot change under
   * it, and this is consulted on every 1 Hz tick.
   */
  private screencastPort(): number | undefined {
    if (this.screencast) return this.screencast.port;
    this.screencast = { port: undefined };
    // A legacy or hand-run directory has no config name to look up, so it gets
    // no link rather than a guess.
    if (!this.config) return undefined;
    for (const ext of [".yaml", ".yml"]) {
      const file = path.join(this.root, "config", `${this.config}${ext}`);
      if (!fs.existsSync(file)) continue;
      this.screencast = { port: readConfig(file, this.config).screencastPort };
      break;
    }
    return this.screencast.port;
  }

  private logFiles(): string[] {
    try {
      return fs
        .readdirSync(path.join(this.dir, "logs"))
        .filter((f) => f.endsWith(".log"))
        .sort()
        .map((f) => path.join(this.dir, "logs", f));
    } catch {
      return [];
    }
  }

  /** Read only the bytes appended since last time, per file. */
  private async ingest(): Promise<void> {
    for (const file of this.logFiles()) {
      let size: number;
      try {
        size = fs.statSync(file).size;
      } catch {
        continue;
      }
      const from = this.offsets.get(file) ?? 0;
      // Truncated or rotated underneath us: start over on this file.
      if (size < from) {
        this.offsets.set(file, 0);
        this.remainders.set(file, "");
        continue;
      }
      if (size === from) continue;

      let handle: fs.promises.FileHandle | undefined;
      try {
        handle = await fs.promises.open(file, "r");
        const length = size - from;
        const buf = Buffer.alloc(length);
        await handle.read(buf, 0, length, from);
        const text = (this.remainders.get(file) ?? "") + buf.toString("utf8");
        const lines = text.split("\n");
        // The crawler may be mid-write; hold the tail until it completes.
        this.remainders.set(file, lines.pop() ?? "");
        for (const line of lines) foldLine(this.facts, line);
        this.offsets.set(file, size);
      } catch {
        // Unreadable this tick; try again next tick.
      } finally {
        await handle?.close();
      }
    }
  }

  /** The directory this tailer is reading, for callers that need to move it. */
  get collectionDir(): string {
    return this.dir;
  }

  private async refreshSizes(now: number): Promise<void> {
    if (now - this.sizes.at < SIZE_REFRESH_MS) return;
    const wacz = this.waczPath();
    const [archive, profile, free] = await Promise.all([
      dirSize(path.join(this.dir, "archive")),
      dirSize(path.join(this.dir, "profile")),
      freeSpace(this.dir_or_cwd()),
    ]);
    this.sizes = { archive, profile, wacz: wacz ? fileSize(wacz) : undefined, free, at: now };
  }

  private dir_or_cwd(): string {
    return fs.existsSync(this.dir) ? this.dir : ".";
  }

  /**
   * The archive for this run, wherever it now is.
   *
   * A finished crawl's wacz is moved into the store's out/, so looking only in
   * the collection directory would find nothing and the run would read as
   * unfinished forever. The outcome marker written at promotion says where it
   * went.
   */
  private waczPath(): string | undefined {
    try {
      const hit = fs.readdirSync(this.dir).find((f) => f.endsWith(".wacz"));
      if (hit) return path.join(this.dir, hit);
    } catch {
      // No collection directory yet.
    }
    return promotedArchive(this.root);
  }

  /** Take a reading. Safe to call at 1 Hz. */
  async read(now: number = Date.now()): Promise<CrawlStats> {
    await this.ingest();
    await this.refreshSizes(now);

    const f = this.facts;
    const bytes = { archive: this.sizes.archive, profile: this.sizes.profile, wacz: this.sizes.wacz };
    const written = (bytes.archive ?? 0) + (bytes.wacz ?? 0);

    this.samples.push({ t: now, crawled: f.crawled, total: f.total, bytes: written });
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();

    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const windowMs = first && last ? last.t - first.t : 0;
    const perMin = (delta: number) => (windowMs > 5_000 ? (delta / windowMs) * 60_000 : undefined);

    const pagesPerMin = first && last ? perMin(last.crawled - first.crawled) : undefined;
    const bytesPerMin = first && last ? perMin(last.bytes - first.bytes) : undefined;
    const discovering = !!first && !!last && last.total > first.total;

    const sinceLastPage = f.lastPageFinishedAt ? now - Date.parse(f.lastPageFinishedAt) : undefined;

    const free = this.sizes.free;
    const diskFullIn =
      free !== undefined && bytesPerMin !== undefined && bytesPerMin > 0
        ? (free / bytesPerMin) * 60_000
        : undefined;

    const waczPath = this.waczPath();
    // By config name, not collection name: `runningCrawls` recovers the config
    // filename from the container's `--config` argument, and a config whose
    // `collection:` differs from its filename is a case the rest of the code
    // goes out of its way to support.
    const running = await this.isRunning(this.config ?? this.name);
    const containerRunning = running === true;
    // Only looked up with nothing running, so a live crawl pays nothing for it.
    const resumable = !containerRunning && !!resumePoint(this.root, this.name);

    return {
      name: this.name,
      config: this.config,
      state: deriveState({ facts: f, wacz: !!waczPath, containerRunning, resumable }),
      phase: f.phase,
      containerRunning,
      containerKnown: running !== undefined,
      crawled: f.crawled,
      total: f.total,
      failed: f.failed,
      excluded: f.excluded,
      rateLimited: f.rateLimited,
      pageLimit: f.pageLimit,
      limitHit: f.limitHit,
      stoppedBy: f.interruptReason === 1 ? "size-limit" : f.interruptReason === 3 ? "failed-limit" : undefined,
      // The crawler logs the interrupt as soon as the signal lands, and the
      // banner of a new run clears it, so this is the current run stopping.
      // A second SIGTERM now would make it exit without saving its state.
      ...(containerRunning && f.interruptReason !== undefined ? { stopping: true } : {}),
      warnings: f.warnings,
      errors: f.errors,
      lastProblem: f.lastProblem,
      pending: f.pendingPages,
      version: f.version,
      screencastPort: this.screencastPort(),
      bytes,
      free,
      waczPath,
      pagesPerMin,
      bytesPerMin,
      sinceLastPage: Number.isFinite(sinceLastPage) ? sinceLastPage : undefined,
      discovering,
      diskFullIn,
      windowMs,
    };
  }
}

/**
 * While a container is alive, trust the log's phase. Once nothing is running, a
 * saved crawl state with work left in it means "resumable" — even when a WACZ
 * exists, because a stopped crawl packages what it has and can still be
 * continued. A crawl that hit sizeLimit or the failed-page limit is "stopped"
 * whatever it wrote. Otherwise a WACZ means done, and no WACZ means "stopped",
 * a case the old plugin folded into `done*` alongside `generateWACZ: false`.
 */
export function deriveState(o: {
  facts: LogFacts;
  wacz: boolean;
  containerRunning: boolean;
  resumable: boolean;
}): CrawlState {
  // With nothing running, no phase can still be in progress. The log's last
  // line says where the crawl got to, not what it is doing now — reading it as
  // the present tense is what made a finished crawl report "writing wacz"
  // indefinitely once its archive had been promoted out of the run directory.
  if (!o.containerRunning) {
    if (o.resumable) return "resumable";
    // sizeLimit and the failed-page limit leave a WACZ behind, but the crawl
    // is incomplete and a resume would stop again at once.
    if (o.facts.interruptReason !== undefined && UNRESUMABLE_REASONS.has(o.facts.interruptReason)) return "stopped";
    if (o.wacz) return "done";
    return o.facts.crawled > 0 || o.facts.total > 0 ? "stopped" : "no-stats";
  }

  if (o.facts.phase === "generating-wacz") return "generating-wacz";
  if (o.facts.phase === "post-crawl") return "post-crawl";
  return o.facts.phase === "starting" ? "no-stats" : "crawling";
}

/** Collection directories present under ./collections. */
export function discoverCollections(cwd: string = process.cwd()): string[] {
  try {
    return fs
      .readdirSync(path.join(cwd, "collections"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}
