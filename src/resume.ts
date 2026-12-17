/**
 * Deciding from the crawler's own files whether a run can be resumed.
 *
 * The crawler writes a state file (`collections/<coll>/crawls/<stamp>-<id>.yaml`)
 * when it is interrupted, and a log (`collections/<coll>/logs/<stamp>.log`) per
 * process. Both names start with a 17-digit stamp (YYYYMMDDhhmmssSSS), so the
 * two can be ordered against each other. Older crawlers named state files
 * `crawl-<stamp>-<id>.yaml`; those are ignored rather than supported.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { foldLines, parseInterruptReason, type LogFacts } from "./log.ts";
import { collectionFor, runsFor, type Store } from "./store.ts";

export interface ResumePoint {
  /** The run directory. */
  root: string;
  /** The collection the run wrote, from its own copy of the config. */
  collection: string;
  /** State file path relative to `root`, as run.sh's fourth argument wants it. */
  stateFile: string;
}

/**
 * InterruptReason values a resume can't get past: sizeLimit (1) and the
 * failed-page limit (3). Resuming would just hit the same limit again.
 */
export const UNRESUMABLE_REASONS: ReadonlySet<number> = new Set([1, 3]);

const CHUNK_BYTES = 64 * 1024;

/** Entries of `dir` whose names begin with exactly 17 digits, newest first. */
function stamped(dir: string, ext: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(ext) && /^\d{17}(?!\d)/.test(f))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

const stampOf = (name: string): string => name.slice(0, 17);

/**
 * Call `each` with every complete line of a file, read a chunk at a time so a
 * long log is never held as one string. Synchronous, as `resumePoint`'s
 * callers are.
 */
function eachLine(file: string, each: (line: string) => void): void {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(CHUNK_BYTES);
    // Bytes, not text, carried between chunks: a chunk can end mid-character.
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, null);
      if (n === 0) break;
      let data = Buffer.concat([rest, buf.subarray(0, n)]);
      let nl: number;
      while ((nl = data.indexOf(0x0a)) !== -1) {
        each(data.subarray(0, nl).toString("utf8"));
        data = data.subarray(nl + 1);
      }
      rest = Buffer.from(data);
    }
    if (rest.length) each(rest.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Why the newest log says the crawl was interrupted. The whole log is read:
 * the line comes at the start of a stop, and finishing the open pages and
 * packaging the WACZ can log a great deal after it. The last match wins.
 */
export function interruptReason(runRoot: string, collection: string): number | undefined {
  const logsDir = path.join(runRoot, "collections", collection, "logs");
  const newest = stamped(logsDir, ".log")[0];
  if (!newest) return undefined;
  let reason: number | undefined;
  try {
    eachLine(path.join(logsDir, newest), (line) => {
      // Cheap test first: most lines are not the one wanted.
      if (!line.includes("Crawler interrupted")) return;
      let message: unknown;
      try {
        message = (JSON.parse(line) as { message?: unknown }).message;
      } catch {
        return; // torn, or not JSON
      }
      if (typeof message === "string") reason = parseInterruptReason(message) ?? reason;
    });
  } catch {
    return undefined;
  }
  return reason;
}

/** Whether a state file's text has queued or pending work. Parsed line-wise; there is no YAML dependency. */
export function stateHasWork(text: string): boolean {
  const lines = text.split("\n");
  return lines.some((l, i) => (l === "  queued:" || l === "  pending:") && (lines[i + 1] ?? "").startsWith("    - "));
}

/** This run, considered alone. Does not ask whether a container is running. */
export function resumePoint(runRoot: string, collection: string): ResumePoint | undefined {
  const base = path.join(runRoot, "collections", collection);
  const state = stamped(path.join(base, "crawls"), ".yaml")[0];
  if (!state) return undefined;
  // A log newer than the state file means a run already started from it (or
  // after it); resuming the stale state would redo that run's work.
  const log = stamped(path.join(base, "logs"), ".log")[0];
  if (log && stampOf(log) >= stampOf(state)) return undefined;

  let text: string;
  try {
    text = fs.readFileSync(path.join(base, "crawls", state), "utf8");
  } catch {
    return undefined;
  }
  if (!stateHasWork(text)) return undefined;

  const reason = interruptReason(runRoot, collection);
  if (reason !== undefined && UNRESUMABLE_REASONS.has(reason)) return undefined;

  return { root: runRoot, collection, stateFile: path.posix.join("collections", collection, "crawls", state) };
}

/**
 * The collection a run wrote: from its own copy of the config, which is what
 * the crawler was given, falling back to the store's current `collection:`.
 */
function runCollection(runRoot: string, config: string, fallback: string): string {
  for (const ext of [".yaml", ".yml"]) {
    const copy = path.join(runRoot, "config", `${config}${ext}`);
    if (fs.existsSync(copy)) return collectionFor(copy, fallback);
  }
  return fallback;
}

/**
 * The newest run for `config` that has its collection directory, if it is
 * resumable. The same run the inventory, `activeRun` and the tailer show, so
 * the offer and the display agree; a newer attempt that died before creating
 * its collection does not hide it.
 */
export function findResumable(store: Store, config: string, collection: string): ResumePoint | undefined {
  for (const root of runsFor(store, config)) {
    const coll = runCollection(root, config, collection);
    if (fs.existsSync(path.join(root, "collections", coll))) return resumePoint(root, coll);
  }
  return undefined;
}

/**
 * What a run's own crawler logs say, folded in name (so time) order. Read from
 * the files rather than through the tailer, which also asks the container
 * engine; here the container is gone and only the record matters.
 */
export function loggedFacts(runRoot: string, collection: string): LogFacts {
  const logsDir = path.join(runRoot, "collections", collection, "logs");
  const lines: string[] = [];
  for (const name of stamped(logsDir, ".log").reverse()) {
    try {
      lines.push(...fs.readFileSync(path.join(logsDir, name), "utf8").split("\n"));
    } catch {
      // An unreadable log is skipped; the facts are then merely less complete.
    }
  }
  return foldLines(lines);
}
