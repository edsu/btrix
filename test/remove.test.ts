/**
 * Discarding one config's crawl. Unlike btrix_clean this deletes archives and
 * configs, so most of what is here is about what it must leave alone: another
 * config's files, shared behaviors, and anything it cannot tie to the name.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEngineCache } from "../src/engine.ts";
import { finishRun } from "../src/finish.ts";
import { CrawlMonitor } from "../src/monitor.ts";
import { applyRemove, type Lookup, planRemove, type RemovePlan } from "../src/remove.ts";
import { ensureStore, prepareRun, resolveStore, type Store } from "../src/store.ts";
import type { CrawlStats } from "../src/stats.ts";
import { createTools } from "../src/tools.ts";

let dir: string;
let store: Store;

const idle: Lookup = async () => ({ ok: true, crawls: [] });

function write(file: string, body: string | Buffer = "x") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

function config(name: string, collection = name, extra = "") {
  return write(path.join(store.configDir, `${name}.yaml`), `collection: ${collection}\n${extra}`);
}
const run = (name: string, stamp = "20261130T101500") =>
  path.dirname(write(path.join(store.runsDir, `${name}-${stamp}`, "blob"), Buffer.alloc(512)));
const failed = (name: string, stamp = "20261129T090000") =>
  path.dirname(write(path.join(store.failedDir, `${name}-${stamp}`, "blob"), Buffer.alloc(512)));
const archive = (base: string, cfg?: string) => {
  const wacz = write(path.join(store.outDir, `${base}.wacz`), Buffer.alloc(256));
  if (cfg) write(path.join(store.outDir, `${base}.btrix.json`), JSON.stringify({ config: `${cfg}.yaml` }));
  return wacz;
};

/** A whole crawl for one config, as btrix leaves it. */
function crawl(name: string) {
  config(name);
  run(name);
  failed(name);
  archive(name, name);
}

async function plan(name: string, lookup: Lookup = idle) {
  const p = await planRemove(store, name, lookup);
  if (!p.ok) throw new Error(`expected a plan, got: ${p.reason}`);
  return p;
}
const paths = (p: Extract<RemovePlan, { ok: true }>) => p.items.map((i) => i.path);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "btrix-remove-"));
  store = ensureStore(resolveStore({ cwd: dir, env: {} }));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("planRemove", () => {
  it("finds an archive promoted by finishRun", async () => {
    // Built by the real producer, so the fixture cannot drift from the
    // sidecar format btrix actually writes.
    config("news");
    const root = prepareRun(store, "news", new Date(2026, 10, 30, 10, 15, 0));
    write(path.join(root, "collections", "news", "news.wacz"), Buffer.alloc(256));
    await finishRun(store, { config: "news", collection: "news", root }, {
      name: "news",
      config: "news",
      state: "done",
      crawled: 1,
      total: 1,
      failed: 0,
    } as CrawlStats);
    const p = await plan("news");
    expect(paths(p)).toContain(path.join(store.outDir, "news.wacz"));
    expect(paths(p)).toContain(path.join(store.outDir, "news.btrix.json"));
  });

  it("plans a .yml config", async () => {
    const yml = write(path.join(store.configDir, "news.yml"), "collection: sul\n");
    archive("sul");
    const p = await plan("news");
    expect(paths(p)).toContain(yml);
    expect(p.unmatched).toContain(path.join(store.outDir, "sul.wacz"));
  });

  it("plans the config, runs, failed runs, archive and sidecar", async () => {
    crawl("news");
    const p = await plan("news");
    expect(p.items.map((i) => i.kind).sort()).toEqual(["archive", "config", "failed", "run", "sidecar"]);
    expect(p.totalBytes).toBeGreaterThan(0);
  });

  it("matches runs exactly, not by prefix", async () => {
    crawl("news");
    crawl("news-archive");
    const p = await plan("news");
    expect(paths(p).filter((x) => x.includes("news-archive"))).toEqual([]);
  });

  it("treats dots in the name literally", async () => {
    crawl("site.v2");
    const other = run("sitexv2");
    const p = await plan("site.v2");
    expect(paths(p)).not.toContain(other);
  });

  it("finds a renamed archive by its sidecar", async () => {
    config("news");
    const renamed = archive("news-20261130T101500", "news");
    const theirs = archive("other", "other");
    const p = await plan("news");
    expect(paths(p)).toContain(renamed);
    expect(paths(p)).not.toContain(theirs);
  });

  it("finds an archive whose collection differs from the config name", async () => {
    config("news", "sul");
    const wacz = archive("sul", "news");
    expect(paths(await plan("news"))).toContain(wacz);
  });

  it("removes a sidecar whose archive is gone", async () => {
    write(path.join(store.outDir, "news.btrix.json"), JSON.stringify({ config: "news.yaml" }));
    const p = await plan("news");
    expect(p.items.map((i) => i.kind)).toEqual(["sidecar"]);
  });

  it("skips a sidecar that is not JSON", async () => {
    crawl("news");
    write(path.join(store.outDir, "x.btrix.json"), "{");
    const p = await planRemove(store, "news", idle);
    expect(p.ok).toBe(true);
  });

  it("leaves sidecar-less archives and reports them", async () => {
    config("news");
    run("news");
    const bare = archive("news");
    const p = await plan("news");
    expect(paths(p)).not.toContain(bare);
    expect(p.unmatched).toContain(bare);
  });

  it("reports referenced behaviors without planning them", async () => {
    config("news", "news", "customBehaviors:\n  - /crawls/config/behaviors/more.js\n");
    write(path.join(store.configDir, "behaviors", "more.js"));
    const p = await plan("news");
    expect(p.behaviors).toEqual(["more.js"]);
    expect(paths(p).filter((x) => x.includes(`${path.sep}behaviors`))).toEqual([]);
  });

  it("flags a run that still holds a WACZ", async () => {
    config("news");
    const r = run("news");
    write(path.join(r, "collections", "news", "news.wacz"));
    const item = (await plan("news")).items.find((i) => i.path === r);
    expect(item?.holdsArchive).toBe(true);
  });

  it("works when the config file is gone", async () => {
    run("news");
    failed("news");
    const p = await plan("news");
    expect(p.items.map((i) => i.kind).sort()).toEqual(["failed", "run"]);
  });

  it("refuses while the config is crawling", async () => {
    crawl("news");
    const p = await planRemove(store, "news", async () => ({ ok: true, crawls: [{ id: "x", config: "news" }] }));
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.reason).toContain("crawling");
  });

  it("refuses when the engine cannot be asked", async () => {
    crawl("news");
    const p = await planRemove(store, "news", async () => ({ ok: false, crawls: [] }));
    expect(p.ok).toBe(false);
  });

  it("refuses an unsafe name", async () => {
    expect((await planRemove(store, "../x", idle)).ok).toBe(false);
  });

  it("refuses when nothing matches", async () => {
    const p = await planRemove(store, "news", idle);
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.reason).toContain("nothing");
  });
});

describe("applyRemove", () => {
  it("deletes exactly the planned paths", async () => {
    crawl("news");
    crawl("news-archive");
    const behavior = write(path.join(store.configDir, "behaviors", "more.js"));
    const p = await plan("news");
    const res = await applyRemove(store, p);
    for (const x of paths(p)) expect(fs.existsSync(x)).toBe(false);
    expect(fs.existsSync(path.join(store.configDir, "news-archive.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(store.outDir, "news-archive.wacz"))).toBe(true);
    expect(fs.readdirSync(store.runsDir)).toEqual(["news-archive-20261130T101500"]);
    expect(fs.existsSync(behavior)).toBe(true);
    expect(res.bytes).toBe(p.totalBytes);
  });

  it("refuses a path outside the store's four directories", async () => {
    crawl("news");
    const elsewhere = path.join(dir, "elsewhere");
    fs.mkdirSync(elsewhere);
    const p = await plan("news");
    const res = await applyRemove(store, { ...p, items: [...p.items, { path: elsewhere, kind: "run" }] });
    expect(res.refused).toContain(elsewhere);
    expect(fs.existsSync(elsewhere)).toBe(true);
  });
});

describe("btrix_remove", () => {
  let tools: ReturnType<typeof createTools>;
  let engineBefore: string | undefined;

  beforeEach(() => {
    // No engine, so the running-crawl check answers without spawning one.
    engineBefore = process.env.BTRIX_ENGINE;
    process.env.BTRIX_ENGINE = "none";
    resetEngineCache();
    tools = createTools(new CrawlMonitor(), () => store);
  });

  afterEach(() => {
    if (engineBefore === undefined) delete process.env.BTRIX_ENGINE;
    else process.env.BTRIX_ENGINE = engineBefore;
    resetEngineCache();
  });

  /** A context whose confirm dialog answers the way the test wants. */
  const withUI = (answer: boolean) => {
    const asked: string[] = [];
    return {
      asked,
      ctx: {
        hasUI: true,
        ui: {
          confirm: async (title: string, message: string) => {
            asked.push(`${title}\n${message}`);
            return answer;
          },
        },
      } as never,
    };
  };

  const remove = (params: unknown, ctx: unknown = {}) =>
    tools.find((t) => t.name === "btrix_remove")!.execute("id", params as never, undefined, undefined, ctx as never);
  const said = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join(" ");

  /** Everything crawl("news") leaves, so a test can check it all survived. */
  const newsFiles = () => [
    path.join(store.configDir, "news.yaml"),
    path.join(store.runsDir, "news-20261130T101500"),
    path.join(store.failedDir, "news-20261129T090000"),
    path.join(store.outDir, "news.wacz"),
    path.join(store.outDir, "news.btrix.json"),
  ];

  it("asks before deleting, listing every path", async () => {
    crawl("news");
    const { asked, ctx } = withUI(true);
    await remove({ name: "news" }, ctx);
    expect(asked).toHaveLength(1);
    for (const f of newsFiles()) expect(asked[0]).toContain(path.basename(f));
    expect(asked[0]).toContain("cannot be undone");
    for (const f of newsFiles()) expect(fs.existsSync(f)).toBe(false);
  });

  it("deletes nothing when the user says no", async () => {
    crawl("news");
    const r = await remove({ name: "news" }, withUI(false).ctx);
    expect(said(r)).toContain("nothing was deleted");
    for (const f of newsFiles()) expect(fs.existsSync(f)).toBe(true);
  });

  it("refuses without a UI", async () => {
    crawl("news");
    const r = await remove({ name: "news" }, {});
    expect(said(r)).toContain("confirm");
    for (const f of newsFiles()) expect(fs.existsSync(f)).toBe(true);
  });

  it("mentions behaviors and unmatched archives it left", async () => {
    config("news", "news", "customBehaviors:\n  - /crawls/config/behaviors/more.js\n");
    run("news");
    archive("news-old");
    const r = await remove({ name: "news" }, withUI(true).ctx);
    expect(said(r)).toContain("more.js");
    expect(said(r)).toContain("news-old.wacz");
  });

  it("accepts a name written with @ or .yaml", async () => {
    crawl("news");
    await remove({ name: "@news.yaml" }, withUI(true).ctx);
    for (const f of newsFiles()) expect(fs.existsSync(f)).toBe(false);
  });

  it("passes a refusal straight through", async () => {
    const { asked, ctx } = withUI(true);
    const r = await remove({ name: "news" }, ctx);
    expect(said(r)).toContain("nothing");
    expect(asked).toHaveLength(0);
  });
});
