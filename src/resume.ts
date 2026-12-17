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
import { runsFor, type Store } from "./store.ts";

export interface ResumePoint {
  /** The run directory. */
  root: string;
  /** State file path relative to `root`, as run.sh's fourth argument wants it. */
  stateFile: string;
}

/**
 * InterruptReason values a resume can't get past: sizeLimit (1) and the
 * failed-page limit (3). Resuming would just hit the same limit again.
 */
export const UNRESUMABLE_REASONS: ReadonlySet<number> = new Set([1, 3]);

const TAIL_BYTES = 256 * 1024;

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

/** The last `TAIL_BYTES` of a file, as text. The cut may fall mid-line. */
function tail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Why the newest log says the crawl was interrupted, read from its last 256 KiB. */
export function interruptReason(runRoot: string, collection: string): number | undefined {
  const logsDir = path.join(runRoot, "collections", collection, "logs");
  const newest = stamped(logsDir, ".log")[0];
  if (!newest) return undefined;
  let text: string;
  try {
    text = tail(path.join(logsDir, newest));
  } catch {
    return undefined;
  }
  let reason: number | undefined;
  for (const line of text.split("\n")) {
    let message: unknown;
    try {
      message = (JSON.parse(line) as { message?: unknown }).message;
    } catch {
      continue; // blank, or the tail began mid-line
    }
    if (typeof message !== "string") continue;
    reason = parseInterruptReason(message) ?? reason;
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

  return { root: runRoot, stateFile: path.posix.join("collections", collection, "crawls", state) };
}

/** The newest run for `config`, if it is resumable. */
export function findResumable(store: Store, config: string, collection: string): ResumePoint | undefined {
  const newest = runsFor(store, config)[0];
  return newest ? resumePoint(newest, collection) : undefined;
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
