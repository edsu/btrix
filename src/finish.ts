/**
 * Promoting a finished crawl out of its run directory.
 *
 * Success means a WACZ exists, not that the container exited 0 — `deriveState`
 * separates `done` / `stopped` / `generating-wacz` for exactly this reason.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { readConfig } from "./config.ts";
import { previousDest, writeOutcomeMarker } from "./outcome.ts";
import { resumePoint } from "./resume.ts";
import { analyzePages, type PagesReport, readPages } from "./pages.ts";
import type { CrawlStats } from "./stats.ts";
import { collectionFor, type Store } from "./store.ts";

export interface Outcome {
  kind: "promoted" | "warc-only" | "failed" | "adopted" | "stopped";
  /** The run was kept in place and `btrix` can resume it. */
  resumable?: boolean;
  /** The crawler stopped itself at a limit a resume cannot get past; the archive is partial. */
  stoppedBy?: CrawlStats["stoppedBy"];
  /** Where the deliverable ended up. */
  dest?: string;
  sidecar?: string;
  /** Where a failed run was parked, for inspection. */
  parked?: string;
  message: string;
}

/**
 * Relative when that is shorter and readable, absolute otherwise. A store moved
 * with `--dir` is not under the cwd, and a `../../../../var/folders/...` chain
 * helps nobody.
 */
function displayPath(target: string, from: string = process.cwd()): string {
  const rel = path.relative(from, target);
  return rel && !rel.startsWith("..") ? rel : target;
}

function findWacz(dir: string): string | undefined {
  try {
    const hit = fs.readdirSync(dir).find((f) => f.endsWith(".wacz"));
    return hit ? path.join(dir, hit) : undefined;
  } catch {
    return undefined;
  }
}

function hasWarcs(archiveDir: string): boolean {
  try {
    return fs.readdirSync(archiveDir).some((f) => f.endsWith(".warc.gz") || f.endsWith(".warc"));
  } catch {
    return false;
  }
}

/**
 * Never overwrite an existing archive: a second crawl of the same site must not
 * silently replace the first one's output.
 */
function freeName(dir: string, base: string, ext: string, runName: string): string {
  const plain = path.join(dir, `${base}${ext}`);
  if (!fs.existsSync(plain)) return plain;
  const stamp = runName.slice(runName.lastIndexOf("-") + 1);
  let candidate = path.join(dir, `${base}-${stamp}${ext}`);
  let n = 2;
  while (fs.existsSync(candidate)) candidate = path.join(dir, `${base}-${stamp}-${n++}${ext}`);
  return candidate;
}

/** The run recorded in the sidecar beside a promoted archive, if there is one. */
function sidecarRun(wacz: string): string | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(`${wacz.replace(/\.wacz$/, "")}.btrix.json`, "utf8"));
    return typeof d.run === "string" ? d.run : undefined;
  } catch {
    return undefined;
  }
}

function writeSidecar(
  target: string,
  store: Store,
  o: FinishOptions,
  stats: CrawlStats,
  review?: PagesReport,
  partial = false,
): string {
  const configFile = path.join(o.root, "config", `${o.config}.yaml`);
  const sidecar = `${target.replace(/\.wacz$/, "")}.btrix.json`;
  let configText: string | undefined;
  try {
    configText = fs.readFileSync(configFile, "utf8");
  } catch {
    configText = undefined;
  }
  // Self-describing deliverable: the same facts the widget rendered, kept with
  // the archive so provenance survives someone emailing the WACZ onwards.
  fs.writeFileSync(
    sidecar,
    JSON.stringify(
      {
        tool: "btrix",
        collection: o.collection,
        config: `${o.config}.yaml`,
        configText,
        crawler: stats.version,
        run: path.basename(o.root),
        finishedAt: new Date().toISOString(),
        // A stopped crawl's archive holds what was captured so far; the
        // resumed crawl's finish replaces it.
        partial: partial || undefined,
        stoppedBy: stats.stoppedBy,
        pages: { crawled: stats.crawled, total: stats.total, failed: stats.failed },
        pageLimit: stats.pageLimit,
        limitHit: stats.limitHit,
        warnings: stats.warnings,
        errors: stats.errors,
        rateLimited: stats.rateLimited,
        lastProblem: stats.lastProblem,
        // Carried here so a review still works after the run directory is
        // pruned: the page index lives inside the wacz, which we would have to
        // unzip to read.
        review,
        stats,
      },
      null,
      2,
    ) + "\n",
  );
  return sidecar;
}

export interface FinishOptions {
  config: string;
  collection: string;
  /** The run directory, which is `WatchTarget.root`. */
  root: string;
}

/**
 * Move the deliverable into `out/`, or park the run under `failed/`.
 *
 * Every rename here is within one store, so it is always a same-volume
 * operation. The `.partial` step means an interrupted move cannot leave a
 * truncated file that looks like a valid archive.
 */
export async function finishRun(store: Store, o: FinishOptions, stats: CrawlStats): Promise<Outcome> {
  // Only runs btrix started are ours to move. A crawl adopted from a legacy or
  // hand-made working directory has its root outside the store, and moving
  // ./collections/<name> out from under someone else's crawl would be wrong.
  const inStore = path.resolve(o.root).startsWith(path.resolve(store.runsDir) + path.sep);
  if (!inStore) {
    const found = findWacz(path.join(o.root, "collections", o.collection));
    return {
      kind: "adopted",
      dest: found,
      message: found
        ? `${o.collection}: finished; wacz at ${displayPath(found)} (left in place — btrix did not start this crawl)`
        : `${o.collection}: finished, but produced no wacz (left in place — btrix did not start this crawl)`,
    };
  }

  const collectionDir = path.join(o.root, "collections", o.collection);
  const runName = path.basename(o.root);
  const wacz = findWacz(collectionDir);

  // Summarise the page index before anything moves.
  const pages = readPages(collectionDir);
  const review = pages.found ? analyzePages(pages) : undefined;

  // A crawl that was stopped with work left keeps its run directory (WARCs and
  // state file), so a later resume can pick up where it left off.
  const resumable = resumePoint(o.root, o.collection) !== undefined;
  // The partial archive an earlier stop left in out/, for this run to replace.
  // Only ever something in out/: never overwrite a file the store does not own.
  // The path alone is not proof it is still ours: the user may have deleted it
  // and a different crawl taken the name. Its sidecar records which run wrote it.
  const earlier = previousDest(o.root);
  const replaceable =
    earlier && path.resolve(path.dirname(earlier)) === path.resolve(store.outDir) && sidecarRun(earlier) === runName
      ? earlier
      : undefined;

  if (resumable && !wacz) {
    writeOutcomeMarker(o.root, { kind: "stopped", resumable: true, dest: replaceable, at: new Date().toISOString() });
    return {
      kind: "stopped",
      resumable: true,
      dest: replaceable,
      message: `${o.collection}: stopped after ${stats.crawled} pages, before the archive was packaged; resume to finish it.`,
    };
  }

  if (wacz) {
    fs.mkdirSync(store.outDir, { recursive: true });
    const dest = replaceable ?? freeName(store.outDir, o.collection, ".wacz", runName);
    // Write beside `dest`, then rename over it: an existing archive is never
    // removed before its replacement is whole.
    const partial = `${dest}.partial`;
    await fs.promises.rename(wacz, partial);
    await fs.promises.rename(partial, dest);
    // A crawl that stopped at its size or failed-page limit is as incomplete
    // as a stopped one, though it cannot be resumed.
    const limit = stats.stoppedBy;
    const sidecar = writeSidecar(dest, store, o, stats, review, resumable || limit !== undefined);
    // Record where it went, or anything later reading this run directory will
    // conclude the crawl never finished.
    writeOutcomeMarker(o.root, {
      kind: "promoted",
      ...(resumable ? { resumable: true } : {}),
      dest,
      sidecar,
      at: new Date().toISOString(),
    });
    return {
      kind: "promoted",
      ...(resumable ? { resumable: true } : {}),
      ...(limit ? { stoppedBy: limit } : {}),
      dest,
      sidecar,
      message: resumable
        ? `${o.collection}: stopped after ${stats.crawled} pages; partial wacz at ${displayPath(dest)}. ` +
          "The crawl can be resumed to finish it."
        : limit
          ? `${o.collection}: stopped after ${stats.crawled} pages because it hit its ` +
            `${limit === "size-limit" ? "size" : "failed-page"} limit; partial wacz at ${displayPath(dest)}. ` +
            "A resume would stop again at once, so crawling the rest means starting over with a higher limit."
          : `${o.collection}: wacz at ${displayPath(dest)}`,
    };
  }

  // No wacz, but WARCs exist. Two quite different situations, and guessing the
  // wrong one misleads: `generateWACZ: false` is a deliberate choice, while a
  // crawl that was stopped or died simply never reached packaging.
  if (hasWarcs(path.join(collectionDir, "archive"))) {
    fs.mkdirSync(store.outDir, { recursive: true });
    const dest = freeName(store.outDir, o.collection, "", runName);
    await fs.promises.rename(collectionDir, dest);
    // Beside the directory, not inside it: `readArchives` and `btrix_review`
    // both look for `<out>/<entry>.btrix.json`, and `freeName` may have given
    // the directory a `-<stamp>` suffix the collection name does not carry.
    const sidecar = writeSidecar(dest, store, o, stats, review);
    writeOutcomeMarker(o.root, { kind: "warc-only", dest, sidecar, at: new Date().toISOString() });
    const wanted = readConfig(path.join(o.root, "config", `${o.config}.yaml`), o.config).generateWacz;
    return {
      kind: "warc-only",
      dest,
      sidecar,
      message: wanted
        ? `${o.collection}: ended before a wacz was written, so the warcs are what there is — ${displayPath(dest)}. ` +
          "They hold the pages that were captured, but ReplayWeb.page needs a wacz, so replaying means re-crawling."
        : `${o.collection}: generateWACZ is off for this config, so the warc directory is the deliverable — ` +
          `${displayPath(dest)}. Set generateWACZ: true if you want to replay it.`,
    };
  }

  writeOutcomeMarker(o.root, { kind: "failed", at: new Date().toISOString() });
  fs.mkdirSync(store.failedDir, { recursive: true });
  const parked = path.join(store.failedDir, runName);
  try {
    await fs.promises.rename(o.root, parked);
  } catch {
    // Leave it where it is rather than lose it.
    return { kind: "failed", parked: o.root, message: `${o.collection}: produced no archive; run kept at ${o.root}` };
  }
  return {
    kind: "failed",
    parked,
    message: `${o.collection}: produced no archive. The run is kept at ${displayPath(parked)} for inspection.`,
  };
}

export { collectionFor };
