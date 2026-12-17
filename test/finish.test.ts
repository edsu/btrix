/**
 * Promoting a finished crawl. Every rename here is within one store, so these
 * are same-volume operations by construction.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { finishRun } from "../src/finish.ts";
import { buildInventory } from "../src/inventory.ts";
import { previousDest, readOutcomeMarker, writeOutcomeMarker } from "../src/outcome.ts";
import { CrawlTailer, type CrawlStats } from "../src/stats.ts";
import { sweepStranded } from "../src/sweep.ts";
import { ensureStore, prepareRun, resolveStore, type Store } from "../src/store.ts";

let dir: string;
let store: Store;

const stats = (over: Partial<CrawlStats> = {}): CrawlStats => ({
  name: "stanford-news",
  config: "sulnews",
  state: "done",
  phase: "generating-wacz",
  containerRunning: false,
  containerKnown: true,
  crawled: 12,
  total: 12,
  failed: 0,
  excluded: 0,
  rateLimited: 0,
  limitHit: false,
  warnings: 0,
  errors: 0,
  pending: [],
  bytes: {},
  discovering: false,
  windowMs: 60_000,
  version: "1.14.3",
  ...over,
});

function makeRun(opts: { wacz?: boolean; warcs?: boolean; second?: number } = {}): string {
  const run = prepareRun(store, "sulnews", new Date(2026, 8, 13, 11, 37, opts.second ?? 5));
  const coll = path.join(run, "collections", "stanford-news");
  fs.mkdirSync(path.join(coll, "archive"), { recursive: true });
  if (opts.wacz) fs.writeFileSync(path.join(coll, "stanford-news.wacz"), Buffer.alloc(4096));
  if (opts.warcs) fs.writeFileSync(path.join(coll, "archive", "rec-1.warc.gz"), Buffer.alloc(2048));
  return run;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "btrix-finish-"));
  store = ensureStore(resolveStore({ cwd: dir, env: {} }));
  fs.writeFileSync(path.join(store.configDir, "sulnews.yaml"), "collection: stanford-news\ngenerateWACZ: true\n");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("finishRun", () => {
  it("promotes the wacz into out/ with a provenance sidecar", async () => {
    const root = makeRun({ wacz: true, warcs: true });
    const out = await finishRun(store, { config: "sulnews", collection: "stanford-news", root }, stats());

    expect(out.kind).toBe("promoted");
    expect(out.dest).toBe(path.join(store.outDir, "stanford-news.wacz"));
    expect(fs.existsSync(out.dest!)).toBe(true);
    // No .partial left behind.
    expect(fs.readdirSync(store.outDir).filter((f) => f.endsWith(".partial"))).toEqual([]);

    const sidecar = JSON.parse(fs.readFileSync(out.sidecar!, "utf8"));
    expect(sidecar.collection).toBe("stanford-news");
    expect(sidecar.config).toBe("sulnews.yaml");
    expect(sidecar.crawler).toBe("1.14.3");
    // The config that produced it travels with the archive.
    expect(sidecar.configText).toContain("collection: stanford-news");
    expect(sidecar.pages).toEqual({ crawled: 12, total: 12, failed: 0 });
  });

  it("never overwrites an existing archive", async () => {
    const first = makeRun({ wacz: true });
    const a = await finishRun(store, { config: "sulnews", collection: "stanford-news", root: first }, stats());

    // A different run directory, as a second crawl really has. (The same one
    // would carry the first run's marker, and so replace its archive.)
    const second = makeRun({ wacz: true, second: 6 });
    const b = await finishRun(store, { config: "sulnews", collection: "stanford-news", root: second }, stats());

    expect(a.dest).not.toBe(b.dest);
    expect(fs.existsSync(a.dest!)).toBe(true);
    expect(fs.existsSync(b.dest!)).toBe(true);
    expect(path.basename(b.dest!)).toMatch(/^stanford-news-20260913T113706(-\d+)?\.wacz$/);
  });

  it("distinguishes generateWACZ being off from a crawl that ended early", async () => {
    // Same outcome on disk, quite different causes; guessing wrong misleads.
    const wanted = makeRun({ warcs: true });
    const a = await finishRun(store, { config: "sulnews", collection: "stanford-news", root: wanted }, stats());
    expect(a.kind).toBe("warc-only");
    expect(a.message).toContain("ended before a wacz was written");
    expect(a.message).toContain("re-crawling");
    expect(fs.existsSync(path.join(a.dest!, "archive", "rec-1.warc.gz"))).toBe(true);

    fs.writeFileSync(path.join(store.configDir, "nowacz.yaml"), "collection: nowacz\ngenerateWACZ: false\n");
    const off = prepareRun(store, "nowacz", new Date(2026, 8, 13, 12, 0, 0));
    const coll = path.join(off, "collections", "nowacz", "archive");
    fs.mkdirSync(coll, { recursive: true });
    fs.writeFileSync(path.join(coll, "rec-1.warc.gz"), Buffer.alloc(64));
    const b = await finishRun(store, { config: "nowacz", collection: "nowacz", root: off }, stats({ name: "nowacz" }));
    expect(b.kind).toBe("warc-only");
    expect(b.message).toContain("generateWACZ is off");
    expect(b.message).toContain("Set generateWACZ: true");

    // Beside the directory, not inside it: written inside, nothing ever reads
    // it, and the archive shows up with no provenance at all.
    expect(b.sidecar).toBe(path.join(store.outDir, "nowacz.btrix.json"));
    const inv = await buildInventory(store);
    const archive = inv.archives.find((a) => a.collection === "nowacz");
    expect(archive?.kind).toBe("warc-dir");
    expect(archive?.provenance?.config).toBe("nowacz.yaml");
    expect(archive?.provenance?.pages).toEqual({ crawled: 12, total: 12, failed: 0 });
  });

  it("parks a run that produced nothing, rather than discarding it", async () => {
    const root = makeRun();
    const out = await finishRun(store, { config: "sulnews", collection: "stanford-news", root }, stats({ state: "stopped" }));

    expect(out.kind).toBe("failed");
    expect(out.parked).toBe(path.join(store.failedDir, "sulnews-20260913T113705"));
    expect(fs.existsSync(out.parked!)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("leaves an adopted crawl where it is", async () => {
    // A hand-run `docker run -v $PWD:/crawls` crawl, or the M1 layout: its root
    // is outside the store, and moving it out from under someone would be wrong.
    const foreign = path.join(dir, "collections", "stanford-news");
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, "stanford-news.wacz"), Buffer.alloc(1024));

    const out = await finishRun(store, { config: "sulnews", collection: "stanford-news", root: dir }, stats());

    expect(out.kind).toBe("adopted");
    expect(out.message).toContain("btrix did not start this crawl");
    expect(fs.existsSync(path.join(foreign, "stanford-news.wacz"))).toBe(true);
    expect(fs.existsSync(store.outDir)).toBe(true);
    expect(fs.readdirSync(store.outDir)).toEqual([]);
  });
});

describe("path reporting", () => {
  it("does not emit a ../../.. chain for a store outside the cwd", async () => {
    const root = makeRun({ wacz: true });
    const out = await finishRun(store, { config: "sulnews", collection: "stanford-news", root }, stats());
    // The temp store is never under this process's cwd.
    expect(out.message).not.toContain("../..");
    expect(out.message).toContain(store.outDir);
  });
});

describe("stopped and resumed runs", () => {
  const COLL = "stanford-news";
  const queuedItem = `    - '{"added":"2026-12-17T02:37:47.267Z","url":"http://example.com/p2","seedId":0,"depth":1,"extraHops":0}'`;

  /** Gives a run an interrupted crawl's leftovers: a log, then a newer state file with queued work. */
  function makeResumable(root: string): void {
    const coll = path.join(root, "collections", COLL);
    fs.mkdirSync(path.join(coll, "logs"), { recursive: true });
    fs.mkdirSync(path.join(coll, "crawls"), { recursive: true });
    fs.writeFileSync(path.join(coll, "logs", "20261217023650709.log"), "");
    fs.writeFileSync(
      path.join(coll, "crawls", `20261217023801053-x-${COLL}.yaml`),
      `state:\n  queued:\n${queuedItem}\n  pending: []\n`,
    );
  }

  /** A newer log, as a resumed process writes: the state file is now stale. */
  function makeNotResumable(root: string): void {
    fs.writeFileSync(path.join(root, "collections", COLL, "logs", "20261217030000000.log"), "");
  }

  const finish = (root: string, s: CrawlStats = stats()) =>
    finishRun(store, { config: "sulnews", collection: COLL, root }, s);
  const waczIn = (root: string, bytes: number) =>
    fs.writeFileSync(path.join(root, "collections", COLL, `${COLL}.wacz`), Buffer.alloc(bytes));
  const outWaczs = () => fs.readdirSync(store.outDir).filter((f) => f.endsWith(".wacz"));

  it("promotes a partial wacz but keeps the run in place for resuming", async () => {
    const root = makeRun({ warcs: true });
    makeResumable(root);
    waczIn(root, 4096);
    const out = await finish(root, stats({ state: "resumable" }));

    expect(out.kind).toBe("promoted");
    expect(out.resumable).toBe(true);
    expect(out.message).toContain("12 pages");
    expect(out.message).toContain("resume");
    expect(fs.statSync(out.dest!).size).toBe(4096);
    expect(JSON.parse(fs.readFileSync(out.sidecar!, "utf8")).partial).toBe(true);
    const archive = (await buildInventory(store)).archives.find((a) => a.path === out.dest);
    expect(archive?.provenance?.partial).toBe(true);
    expect(fs.existsSync(path.join(root, "collections", COLL, "archive", "rec-1.warc.gz"))).toBe(true);
    expect(fs.readdirSync(path.join(root, "collections", COLL, "crawls"))).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "collections", COLL, `${COLL}.wacz`))).toBe(false);
    expect(readOutcomeMarker(root)).toMatchObject({ kind: "promoted", resumable: true, dest: out.dest, sidecar: out.sidecar });
  });

  it("replaces the partial archive when the resumed crawl finishes", async () => {
    const root = makeRun({ warcs: true });
    makeResumable(root);
    waczIn(root, 4096);
    const first = await finish(root);

    // The resumed process logged, so the state file is stale.
    makeNotResumable(root);
    fs.writeFileSync(path.join(root, "collections", COLL, `${COLL}.wacz`), Buffer.alloc(9000));
    const second = await finish(root);

    expect(second.kind).toBe("promoted");
    expect(second.resumable).toBeUndefined();
    expect(second.dest).toBe(first.dest);
    expect(outWaczs()).toHaveLength(1);
    expect(fs.statSync(second.dest!).size).toBe(9000);
    expect(fs.readdirSync(store.outDir).filter((f) => f.endsWith(".partial"))).toEqual([]);
    const sidecar = JSON.parse(fs.readFileSync(second.sidecar!, "utf8"));
    expect(sidecar.partial).toBeUndefined();
    expect(readOutcomeMarker(root)).toMatchObject({ kind: "promoted", dest: first.dest });
    expect(readOutcomeMarker(root)?.resumable).toBeUndefined();
  });

  it("replaces the previous archive again when stopped a second time", async () => {
    const root = makeRun({ warcs: true });
    makeResumable(root);
    waczIn(root, 4096);
    const first = await finish(root);

    // Resumed, then stopped again: newer log, then a newer state file.
    makeNotResumable(root);
    fs.writeFileSync(
      path.join(root, "collections", COLL, "crawls", `20261217040000000-x-${COLL}.yaml`),
      `state:\n  queued:\n${queuedItem}\n  pending: []\n`,
    );
    waczIn(root, 6000);
    const second = await finish(root);

    expect(second.resumable).toBe(true);
    expect(second.dest).toBe(first.dest);
    expect(outWaczs()).toHaveLength(1);
    expect(fs.statSync(second.dest!).size).toBe(6000);
  });

  it("keeps a resumable run with only WARCs in place and says so", async () => {
    const root = makeRun({ warcs: true });
    makeResumable(root);
    const out = await finish(root, stats({ state: "resumable" }));

    expect(out.kind).toBe("stopped");
    expect(out.resumable).toBe(true);
    expect(out.message).toBe(`${COLL}: stopped after 12 pages, before the archive was packaged; resume to finish it.`);
    expect(fs.existsSync(root)).toBe(true);
    expect(fs.existsSync(path.join(root, "collections", COLL, "archive", "rec-1.warc.gz"))).toBe(true);
    expect(fs.existsSync(store.failedDir) ? fs.readdirSync(store.failedDir) : []).toEqual([]);
    expect(fs.existsSync(store.outDir) ? fs.readdirSync(store.outDir) : []).toEqual([]);
    expect(readOutcomeMarker(root)).toMatchObject({ kind: "stopped", resumable: true });
  });

  it("promotes under the usual name when the partial archive was deleted", async () => {
    const root = makeRun({ warcs: true });
    makeResumable(root);
    waczIn(root, 4096);
    const first = await finish(root);
    fs.rmSync(first.dest!);

    makeNotResumable(root);
    waczIn(root, 9000);
    const second = await finish(root);

    expect(second.kind).toBe("promoted");
    expect(second.dest).toBe(path.join(store.outDir, `${COLL}.wacz`));
    expect(fs.statSync(second.dest!).size).toBe(9000);
  });

  it("leaves a run with WARCs but no state file as warc-only, as before", async () => {
    const root = makeRun({ warcs: true });
    const out = await finish(root);

    expect(out.kind).toBe("warc-only");
    expect(out.resumable).toBeUndefined();
    expect(fs.existsSync(root)).toBe(true);
  });

  it("does not overwrite another crawl's archive that took a deleted partial's name", async () => {
    const a = makeRun({ warcs: true });
    makeResumable(a);
    waczIn(a, 4096);
    const partial = await finish(a);
    fs.rmSync(partial.dest!);

    // A different run takes the freed name with a complete archive.
    const b = makeRun({ warcs: true, second: 6 });
    waczIn(b, 7777);
    const other = await finish(b);
    expect(other.dest).toBe(partial.dest);

    // Run A is resumed and finishes.
    makeNotResumable(a);
    waczIn(a, 9000);
    const resumed = await finish(a);

    expect(fs.statSync(other.dest!).size).toBe(7777);
    expect(resumed.dest).not.toBe(other.dest);
    expect(fs.statSync(resumed.dest!).size).toBe(9000);
  });

  it("does not replace an archive that is outside out/", async () => {
    const root = makeRun({ warcs: true });
    const stray = path.join(dir, "elsewhere.wacz");
    fs.writeFileSync(stray, Buffer.alloc(77));
    fs.writeFileSync(path.join(root, ".btrix-outcome.json"), JSON.stringify({ kind: "promoted", dest: stray, at: "x" }));
    waczIn(root, 500);
    const out = await finish(root);

    expect(out.dest).toBe(path.join(store.outDir, `${COLL}.wacz`));
    expect(fs.statSync(stray).size).toBe(77);
  });

  it("marks a size-limited archive partial, says why, and records the reason", async () => {
    const root = makeRun({ warcs: true });
    waczIn(root, 4096);
    const out = await finish(root, stats({ state: "stopped", stoppedBy: "size-limit" }));

    expect(out.kind).toBe("promoted");
    expect(out.resumable).toBeUndefined();
    expect(out.stoppedBy).toBe("size-limit");
    expect(out.message).toContain("size limit");
    const sidecar = JSON.parse(fs.readFileSync(out.sidecar!, "utf8"));
    expect(sidecar.partial).toBe(true);
    expect(sidecar.stoppedBy).toBe("size-limit");
    const archive = (await buildInventory(store)).archives.find((a) => a.path === out.dest);
    expect(archive?.provenance).toMatchObject({ partial: true, stoppedBy: "size-limit" });
  });

  it("says a failed-page-limit stop hit that limit", async () => {
    const root = makeRun({ warcs: true });
    waczIn(root, 4096);
    const out = await finish(root, stats({ state: "stopped", stoppedBy: "failed-limit" }));
    expect(out.message).toContain("failed-page limit");
    expect(JSON.parse(fs.readFileSync(out.sidecar!, "utf8")).partial).toBe(true);
  });

  // Across the sweep and finishRun: a resumed crawl that finished while btrix
  // was closed replaces the partial archive its stop left in out/.
  it("sweeps a resumed run that finished unwatched and replaces its partial archive", async () => {
    const root = makeRun({ warcs: true });
    makeResumable(root);
    waczIn(root, 4096);
    const first = await finish(root);
    writeOutcomeMarker(root, { kind: "resuming", dest: first.dest, at: "2026-12-17T03:00:00.000Z" });
    makeNotResumable(root);
    waczIn(root, 9000);

    const swept = await sweepStranded(store, {
      lookup: async () => ({ ok: true, crawls: [] }),
      finish: async (run) => finishRun(store, run, await new CrawlTailer(run.collection, run.root, run.config, async () => false).read()),
    });

    expect(swept.promoted).toHaveLength(1);
    expect(swept.promoted[0]?.dest).toBe(first.dest);
    expect(outWaczs()).toEqual([`${COLL}.wacz`]);
    expect(fs.statSync(first.dest!).size).toBe(9000);
    expect(JSON.parse(fs.readFileSync(first.sidecar!, "utf8")).partial).toBeUndefined();
    expect(readOutcomeMarker(root)).toMatchObject({ kind: "promoted", dest: first.dest });
  });

  it("previousDest only names an existing wacz", () => {
    const root = makeRun();
    expect(previousDest(root)).toBeUndefined();
    const dest = path.join(dir, "x.wacz");
    fs.writeFileSync(path.join(root, ".btrix-outcome.json"), JSON.stringify({ kind: "resuming", dest, at: "x" }));
    expect(previousDest(root)).toBeUndefined();
    fs.writeFileSync(dest, "z");
    expect(previousDest(root)).toBe(dest);
    fs.writeFileSync(path.join(root, ".btrix-outcome.json"), JSON.stringify({ kind: "warc-only", dest: dir, at: "x" }));
    expect(previousDest(root)).toBeUndefined();
  });
});
