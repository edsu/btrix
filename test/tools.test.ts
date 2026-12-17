/**
 * Tool guard paths that need neither a container nor a model.
 *
 * The paths that do start a container are left to manual end-to-end runs.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readOutcomeMarker, writeOutcomeMarker } from "../src/outcome.ts";
import type { CrawlStats } from "../src/stats.ts";
import { EVAL_TIMEOUT_MS } from "../src/cdp.ts";
import { CrawlMonitor } from "../src/monitor.ts";
import { ensureStore, resolveStore, type Store } from "../src/store.ts";
import {
  configPath,
  createTools,
  EVAL_VALUE_MAX,
  listConfigs,
  normalizeName,
  resolveTarget,
  runningConfigFor,
} from "../src/tools.ts";

let dir: string;
let store: Store;
let tools: ReturnType<typeof createTools>;
let monitor: CrawlMonitor;

const tool = (name: string) => tools.find((t) => t.name === name)!;
const run = (t: any, params: any) => t.execute("id", params, undefined, undefined, {} as any);
const said = (r: any) => r.content.map((c: any) => c.text).join(" ");

const writeConfig = (name: string, body = "seeds: []\n") =>
  fs.writeFileSync(path.join(store.configDir, `${name}.yaml`), body);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "btrix-tools-"));
  store = ensureStore(resolveStore({ cwd: dir, env: {} }));
  monitor = new CrawlMonitor();
  // Nothing running, whatever this machine's engine says: a real crawl on the
  // host used to leak into tests that assume an idle engine.
  tools = createTools(monitor, () => store, undefined, undefined, undefined, { runningCrawls: async () => [] });
});

afterEach(() => {
  monitor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("btrix_run guards", () => {
  // These answer without a container engine, and that is the point rather
  // than an accident: CI has no usable docker or podman, and until the
  // config check moved ahead of the engine check both of these got told
  // "No docker or podman found" instead. A typo'd config name is not a
  // Docker problem, and saying so sends people to fix the wrong thing.
  it("names a missing config without needing a container engine", async () => {
    const out = said(await run(tool("btrix_run"), { config: "nope" }));
    expect(out).toContain("No nope.yaml");
    expect(out).toContain("no configs yet");
  });

  it("lists the configs that do exist when the name is wrong", async () => {
    writeConfig("sulnews");
    fs.writeFileSync(path.join(store.configDir, "cultprotest.yml"), "seeds: []\n");
    const out = said(await run(tool("btrix_run"), { config: "typo" }));
    expect(out).toContain("cultprotest");
    expect(out).toContain("sulnews");
    // Whatever the engine's state, this answer does not mention it.
    expect(out).not.toMatch(/docker|podman/i);
  });
});

// The spawn path deliberately has no automated test: it would pull a 2.4GB
// image and start a real crawl. It is covered by the manual end-to-end run in
// the README.
describe("config resolution", () => {
  it("accepts a name with or without its extension", () => {
    writeConfig("sulnews");
    fs.writeFileSync(path.join(store.configDir, "cultprotest.yml"), "seeds: []\n");

    expect(normalizeName("sulnews.yaml")).toBe("sulnews");
    expect(normalizeName(" cultprotest.yml ")).toBe("cultprotest");
    expect(configPath(store, normalizeName("sulnews.yaml"))).toContain("sulnews.yaml");
    expect(configPath(store, "cultprotest")).toContain("cultprotest.yml");
    expect(configPath(store, "ghost")).toBeUndefined();
    expect(listConfigs(store)).toEqual(["cultprotest", "sulnews"]);
  });
});

describe("resolveTarget", () => {
  it("finds a finished run through a collection name that differs from the config", () => {
    writeConfig("sulnews", "collection: stanford-news\n");
    const run1 = path.join(store.runsDir, "sulnews-20260913T100000");
    fs.mkdirSync(path.join(run1, "collections", "stanford-news"), { recursive: true });

    const target = resolveTarget(store, monitor, "sulnews");
    expect(target).toEqual({ config: "sulnews", collection: "stanford-news", root: run1 });
  });

  it("prefers the newest run", () => {
    writeConfig("sulnews", "collection: stanford-news\n");
    for (const stamp of ["sulnews-20260913T100000", "sulnews-20260913T120000"]) {
      fs.mkdirSync(path.join(store.runsDir, stamp, "collections", "stanford-news"), { recursive: true });
    }
    expect(resolveTarget(store, monitor, "sulnews")?.root).toBe(path.join(store.runsDir, "sulnews-20260913T120000"));
  });

  it("falls back to a legacy top-level collections directory", () => {
    fs.mkdirSync(path.join(dir, "collections", "oldcrawl"), { recursive: true });
    expect(resolveTarget(store, monitor, "oldcrawl", dir)).toEqual({
      config: "oldcrawl",
      collection: "oldcrawl",
      root: dir,
    });
  });

  it("returns nothing for a config that has never run", () => {
    writeConfig("sulnews");
    expect(resolveTarget(store, monitor, "sulnews")).toBeUndefined();
  });
});

/**
 * btrix_stop used to take only a config name, while status, review and view
 * take a collection name too -- so a name the model had just used with one of
 * them was "not running" to stop.
 */
describe("runningConfigFor", () => {
  it("finds a running crawl by its config name, with or without the extension", () => {
    writeConfig("sulnews", "collection: stanford-news\n");
    expect(runningConfigFor(store, ["sulnews"], "sulnews")).toBe("sulnews");
    expect(runningConfigFor(store, ["sulnews"], "sulnews.yaml")).toBe("sulnews");
  });

  it("finds a running crawl by its collection name", () => {
    writeConfig("sulnews", "collection: stanford-news\n");
    expect(runningConfigFor(store, ["other", "sulnews"], "stanford-news")).toBe("sulnews");
  });

  it("finds nothing for a name that is neither", () => {
    writeConfig("sulnews", "collection: stanford-news\n");
    expect(runningConfigFor(store, ["sulnews"], "elsewhere")).toBeUndefined();
  });
});

describe("btrix_status guards", () => {
  it("asks for a name when nothing is running", async () => {
    const out = said(await run(tool("btrix_status"), {}));
    expect(out).toContain("No crawl is running");
  });

  it("points at btrix_run when the config exists but has never run", async () => {
    writeConfig("sulnews");
    const out = said(await run(tool("btrix_status"), { name: "sulnews" }));
    expect(out).toContain("Nothing crawled for sulnews yet");
    expect(out).toContain("start it with btrix_run");
  });

  it("reads a run that exists", async () => {
    writeConfig("sulnews", "collection: stanford-news\n");
    const logs = path.join(store.runsDir, "sulnews-20260913T100000", "collections", "stanford-news", "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      path.join(logs, "a.log"),
      JSON.stringify({ context: "crawlStatus", message: "Crawl statistics", details: { crawled: 3, total: 8 } }) + "\n",
    );
    const result: any = await run(tool("btrix_status"), { name: "sulnews" });
    expect(said(result)).toContain("3/8 pages");
    expect(result.details.crawled).toBe(3);
    // The collection name, not the config name, is what was crawled.
    expect(result.details.name).toBe("stanford-news");
    expect(result.details.config).toBe("sulnews");
  });
});

describe("btrix_review", () => {
  const HEADER = `{"format":"json-pages-1.0","id":"pages","title":"Seed Pages","hasText":"true"}`;
  const page = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ url: "https://x.test/", title: "Home", status: 200, mime: "text/html", loadState: 4, seed: true, text: "a".repeat(3000), ...over });

  it("reviews a run's page index in place", async () => {
    writeConfig("sulnews", "collection: stanford-news\ngenerateWACZ: true\n");
    const coll = path.join(store.runsDir, "sulnews-20260913T100000", "collections", "stanford-news");
    fs.mkdirSync(path.join(coll, "pages"), { recursive: true });
    fs.writeFileSync(path.join(coll, "pages", "pages.jsonl"), [HEADER, page(), page({ url: "https://x.test/b", status: 404 })].join("\n"));

    const result: any = await run(tool("btrix_review"), { name: "sulnews" });
    const out = said(result);
    expect(out).toContain("2 pages captured");
    expect(out).toContain("404 ‹https://x.test/b›");
    expect(result.details.report.total).toBe(2);
  });

  it("does not call a finished crawl partial, or name internal state", async () => {
    writeConfig("sulnews", "collection: stanford-news\ngenerateWACZ: true\n");
    const coll = path.join(store.runsDir, "sulnews-20260913T100000", "collections", "stanford-news");
    fs.mkdirSync(path.join(coll, "pages"), { recursive: true });
    fs.mkdirSync(path.join(coll, "logs"), { recursive: true });
    fs.writeFileSync(path.join(coll, "pages", "pages.jsonl"), [HEADER, page()].join("\n"));
    // No wacz and no container, so nothing is running: the review is of
    // whatever was captured, and must not claim to be partial.
    const out = said(await run(tool("btrix_review"), { name: "sulnews" }));
    expect(out).not.toContain("still running");
    // And it must never surface an internal state name to the user.
    expect(out).not.toContain("no-stats");
  });

  it("falls back to the summary stored with the archive", async () => {
    writeConfig("sulnews", "collection: stanford-news\ngenerateWACZ: true\n");
    fs.writeFileSync(path.join(store.outDir, "stanford-news.wacz"), Buffer.alloc(32));
    fs.writeFileSync(
      path.join(store.outDir, "stanford-news.btrix.json"),
      JSON.stringify({ config: "sulnews.yaml", review: { seedPages: 5, extraPages: 2, total: 7, hasText: true, medianTextLength: 900, hosts: [], offHost: [], statuses: [], notOk: [], mimes: [], repeatedTitles: [], thinPages: [], emptyText: 0, partialLoads: [], truncated: false } }),
    );
    const result: any = await run(tool("btrix_review"), { name: "stanford-news" });
    expect(said(result)).toContain("7 pages captured");
    expect(result.details.fromSidecar).toBe(true);
  });

  it("says plainly when there is nothing left to review", async () => {
    writeConfig("sulnews", "collection: stanford-news\ngenerateWACZ: true\n");
    fs.writeFileSync(path.join(store.outDir, "stanford-news.wacz"), Buffer.alloc(32));
    const out = said(await run(tool("btrix_review"), { name: "stanford-news" }));
    expect(out).toContain("no page index is available");
    expect(out).toContain("btrix_view");
  });

  it("asks which crawl when there are several", async () => {
    writeConfig("a", "collection: a\n");
    writeConfig("b", "collection: b\n");
    for (const n of ["a", "b"]) fs.writeFileSync(path.join(store.outDir, `${n}.wacz`), Buffer.alloc(8));
    expect(said(await run(tool("btrix_review"), {}))).toContain("Several crawls");
  });
});

describe("the launcher's tool allowlist", () => {
  it("lists every tool that is actually registered", async () => {
    // It drifted once: six tools were unreachable through the btrix command
    // while working fine under `pi -e .`, because this list was written before
    // they existed.
    const { BTRIX_TOOLS } = await import("../src/toolnames.js");
    const registered = createTools(monitor, () => store)
      .map((t) => t.name)
      .sort();
    expect([...BTRIX_TOOLS].sort()).toEqual(registered);
  });

  it("keeps read, and grants no shell", async () => {
    const { HELPER_TOOLS } = await import("../src/toolnames.js");
    const granted: readonly string[] = HELPER_TOOLS;

    // pi only lists skills in the system prompt when read or bash is enabled,
    // and bash is not on offer.
    expect(granted).toContain("read");

    // Every tool the model gets takes a path, so the scope in paths.ts applies
    // to all of them. A shell could not be held to it: $HOME, subshells and
    // eval defeat any inspection of the command.
    expect(granted).not.toContain("bash");
    expect(granted).not.toContain("powershell");

    // What bash was actually granted for -- looking at crawler output.
    expect(granted).toEqual(expect.arrayContaining(["ls", "grep", "find"]));
  });
});

describe("what the tools tell the model", () => {
  it("gives every tool a one-line summary, which is what pi -e lists", () => {
    for (const t of createTools(monitor, () => store)) expect(t.promptSnippet, t.name).toBeTruthy();
  });

  it("keeps usage advice in the description, which reaches the model in both modes", () => {
    // pi drops promptGuidelines whenever --system-prompt is given, so under
    // the launcher a guideline is never seen.
    for (const t of createTools(monitor, () => store)) expect(t.promptGuidelines, t.name).toBeUndefined();
  });

  it("says btrix_stop takes a collection name as well as a config name", () => {
    const d = (tool("btrix_stop").parameters as any).properties.name.description;
    expect(d).toMatch(/config or collection name/i);
  });

  it("says btrix_run needs a config that has already been written", () => {
    const d = tool("btrix_run").description.replace(/\s+/g, " ");
    expect(d).toMatch(/new-crawl/);
    expect(d).toMatch(/btrix_list/);
  });

  it("puts a parameter's few valid values in the schema, not only in prose", () => {
    const param = (name: string, key: string) => (tool(name).parameters as any).properties[key];
    expect(param("btrix_clean", "what")).toMatchObject({ type: "string", enum: ["failed", "runs", "both"] });
    expect(param("btrix_browser", "use")).toMatchObject({ type: "string", enum: ["local", "crawler"] });
  });

  it("writes enums as a plain enum, which every provider reads", () => {
    // Google and some others mishandle anyOf/const, which is what a typebox
    // union of literals produces.
    for (const t of createTools(monitor, () => store)) {
      expect(JSON.stringify(t.parameters), t.name).not.toMatch(/"(anyOf|oneOf|const)"/);
    }
  });
});

describe("btrix_eval's description", () => {
  const description = () => tool("btrix_eval").description;

  it("says promises are awaited, so click-then-wait fits in one call", () => {
    // cdp.ts evaluates with awaitPromise; without being told, a model splits
    // the click and the count across calls and races the page.
    expect(description()).toMatch(/promise/i);
  });

  it("says the value comes back as JSON, so a DOM node arrives empty", () => {
    // returnByValue: a returned element is {}, which reads as "found nothing".
    expect(description()).toMatch(/JSON/);
    expect(description()).toMatch(/element/i);
  });

  it("states how long an expression gets, from the limit itself", () => {
    // A wait-for-content loop longer than this is stopped, so the model has to
    // know to split it.
    expect(description()).toContain(`${EVAL_TIMEOUT_MS / 1000} seconds`);
  });

  it("states the cap the value is cut at, from the cap itself", () => {
    expect(description()).toContain(EVAL_VALUE_MAX.toLocaleString("en-US"));
  });
});

describe("btrix_view's description", () => {
  it("does not promise a fully local replay unconditionally", () => {
    // Without the vendored viewer the link goes to replayweb.page, which is
    // the case that fails in some browsers.
    expect(tool("btrix_view").description).toMatch(/goes to replayweb\.page instead/);
  });
});

/**
 * btrix_stop sends one SIGTERM. The crawler needs its time to save its place,
 * and a second stop that escalated would cut that short, so asking again says
 * why it will not. The engine is faked: a real `kill` here would hit whatever
 * crawl happens to be running on the machine.
 */
describe("btrix_stop", () => {
  it("signals once however often it is asked, and explains the second time", async () => {
    const stopped: string[] = [];
    const fakeTools = createTools(monitor, () => store, undefined, undefined, undefined, {
      runningCrawls: async () => [{ id: "x1", config: "site" }],
      stopCrawl: async (name: string) => {
        stopped.push(name);
        return 1;
      },
    });
    const stop = fakeTools.find((t) => t.name === "btrix_stop")!;

    const first = said(await run(stop, {}));
    expect(first).toContain("can be resumed");
    expect(monitor.isStopping("site")).toBe(true);

    const second = said(await run(stop, { name: "site" }));
    expect(second).toContain("already stopping");
    expect(stopped).toEqual(["site"]);
  });

  it("does not mark a crawl stopping when nothing was signalled", async () => {
    const fakeTools = createTools(monitor, () => store, undefined, undefined, undefined, {
      runningCrawls: async () => [{ id: "x1", config: "site" }],
      stopCrawl: async () => 0,
    });
    const out = said(await run(fakeTools.find((t) => t.name === "btrix_stop")!, {}));
    expect(out).toContain("Could not stop");
    expect(monitor.isStopping("site")).toBe(false);
  });

  it("does not signal again after the crawl is watched, as btrix_status does", async () => {
    const stopped: string[] = [];
    const fakeTools = createTools(monitor, () => store, undefined, undefined, undefined, {
      runningCrawls: async () => [{ id: "x1", config: "site" }],
      stopCrawl: async (name: string) => {
        stopped.push(name);
        return 1;
      },
    });
    const stop = fakeTools.find((t) => t.name === "btrix_stop")!;
    await run(stop, {});
    monitor.watch({ config: "site", collection: "site", root: dir });
    expect(said(await run(stop, {}))).toContain("already stopping");
    expect(stopped).toEqual(["site"]);
  });

  it("lets two overlapping stops signal only once", async () => {
    const stopped: string[] = [];
    const fakeTools = createTools(monitor, () => store, undefined, undefined, undefined, {
      runningCrawls: async () => [{ id: "x1", config: "site" }],
      stopCrawl: async (name: string) => {
        stopped.push(name);
        await new Promise((r) => setTimeout(r, 20));
        return 1;
      },
    });
    const stop = fakeTools.find((t) => t.name === "btrix_stop")!;
    await Promise.all([run(stop, {}), run(stop, {})]);
    expect(stopped).toEqual(["site"]);
  });

  // The monitor's flag is in memory, so after a btrix restart only the log
  // remembers the first signal. A second one would lose the saved state.
  it("does not signal a crawl whose log says it is already stopping, with no flag set", async () => {
    writeConfig("site", "collection: exp\nseeds: []\n");
    const logs = path.join(store.runsDir, "site-20261217T023650", "collections/exp/logs");
    fs.mkdirSync(logs, { recursive: true });
    const line = (context: string, message: string, details: object = {}) =>
      JSON.stringify({ timestamp: "2026-12-17T02:38:00.000Z", logLevel: "info", context, message, details });
    fs.writeFileSync(
      path.join(logs, "20261217023650709.log"),
      [
        line("general", "Browsertrix-Crawler 1.14.3 (with warcio.js 2.4.7)"),
        line("crawlStatus", "Crawl statistics", { crawled: 3, total: 9 }),
        line("general", "Crawler interrupted: (reason: 0), gracefully finishing current pages"),
      ].join("\n") + "\n",
    );
    const live = new CrawlMonitor({ isCrawlRunning: async () => true });
    const stopped: string[] = [];
    const fakeTools = createTools(live, () => store, undefined, undefined, undefined, {
      runningCrawls: async () => [{ id: "x1", config: "site" }],
      stopCrawl: async (name: string) => {
        stopped.push(name);
        return 1;
      },
    });
    const out = said(await run(fakeTools.find((t) => t.name === "btrix_stop")!, {}));
    live.dispose();
    expect(out).toContain("already stopping");
    expect(stopped).toEqual([]);
  });

  it("clears the stopping flag when the engine call throws, so a retry signals", async () => {
    let calls = 0;
    const fakeTools = createTools(monitor, () => store, undefined, undefined, undefined, {
      runningCrawls: async () => [{ id: "x1", config: "site" }],
      stopCrawl: async () => {
        if (++calls === 1) throw new Error("engine down");
        return 1;
      },
    });
    const stop = fakeTools.find((t) => t.name === "btrix_stop")!;
    expect(said(await run(stop, {}))).toContain("Could not ask site to stop: engine down");
    expect(monitor.isStopping("site")).toBe(false);
    expect(said(await run(stop, {}))).toContain("can be resumed");
    expect(calls).toBe(2);
  });
});

/**
 * Resuming from btrix_run. Everything that could touch the machine's engine is
 * faked: the spawn (run.sh would start a container), the engine checks, and the
 * monitor's watch and stats (which would ask `docker ps`).
 */
describe("btrix_run resume", () => {
  const STATE = "collections/exp/crawls/20261217023801053-x-exp.yaml";
  const logLine = (message: string) =>
    JSON.stringify({ timestamp: "2026-12-17T02:38:00.000Z", logLevel: "info", context: "general", message, details: {} });
  const stateText =
    "state:\n  finished:\n    - a\n  queued:\n    - '{\"url\":\"http://x/p\"}'\n  pending: []\n  failed: []\n";

  let spawned: { args: string[]; env?: NodeJS.ProcessEnv }[];
  let fake: ReturnType<typeof createTools>;

  const stats: CrawlStats = {
    name: "exp",
    state: "crawling",
    phase: "crawling",
    containerRunning: true,
    containerKnown: true,
    crawled: 1,
    total: 5,
    failed: 0,
    excluded: 0,
    rateLimited: 0,
    limitHit: false,
    warnings: 0,
    errors: 0,
    pending: [],
    bytes: {},
    discovering: false,
    windowMs: 0,
  };

  /** A stopped run in the store, newer runs first by name. */
  function stoppedRun(stamp: string, opts: { banner?: boolean; config?: string; version?: string } = {}): string {
    const root = path.join(store.runsDir, `site-${stamp}`);
    fs.mkdirSync(path.join(root, "collections/exp/logs"), { recursive: true });
    fs.mkdirSync(path.join(root, "collections/exp/crawls"), { recursive: true });
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.writeFileSync(path.join(root, "config/site.yaml"), opts.config ?? "collection: exp\nseeds: []\n");
    const lines = [
      ...(opts.banner === false ? [] : [logLine(`Browsertrix-Crawler ${opts.version ?? "1.14.3"} (with warcio.js 2.4.7)`)]),
      logLine("Crawl statistics"),
    ].join("\n");
    fs.writeFileSync(path.join(root, "collections/exp/logs/20261217023650709.log"), lines + "\n");
    fs.writeFileSync(path.join(root, STATE), stateText);
    return root;
  }

  beforeEach(() => {
    spawned = [];
    writeConfig("site", "collection: exp\nseeds: []\n");
    monitor.watch = () => undefined;
    monitor.stats = async () => stats;
    fake = createTools(monitor, () => store, undefined, undefined, undefined, {
      engineStatus: async () => ({ usable: true, bin: "docker" }),
      isCrawlRunning: async () => false,
      spawnRunner: (args, options) => {
        spawned.push({ args, env: options.env });
        // A resumed crawler starts a log newer than the state file; the
        // startup wait looks for it before saying the crawl resumed.
        if (args[3]) fs.writeFileSync(path.join(args[1]!, "collections/exp/logs/20261217040000000.log"), "");
        return { unref: () => undefined, on: () => undefined };
      },
    });
  });

  const runSite = (params: object = {}) => run(fake.find((t) => t.name === "btrix_run")!, { config: "site", ...params });
  const runDirs = () => fs.readdirSync(store.runsDir).sort();

  it("asks which to do when a run can be resumed, and starts nothing", async () => {
    stoppedRun("20261217T023650");
    const out = said(await runSite());
    expect(out).toContain("Resume it");
    expect(out).toContain("start over");
    expect(out).toContain("failed before the stop stay failed");
    expect(out).not.toContain("config has changed");
    expect(spawned).toEqual([]);
    expect(runDirs()).toEqual(["site-20261217T023650"]);
  });

  it("also says when the config has changed since the run started", async () => {
    stoppedRun("20261217T023650", { config: "collection: exp\nseeds: [old]\n" });
    const out = said(await runSite());
    expect(out).toContain("config has changed");
    expect(spawned).toEqual([]);
  });

  it("resumes in the same run directory, pinned to the logged version", async () => {
    const root = stoppedRun("20261217T023650");
    writeOutcomeMarker(root, { kind: "stopped", dest: "/out/site.wacz", at: "2026-12-17T02:40:00.000Z" });
    monitor.requestStop("site");

    const out = said(await runSite({ mode: "resume" }));

    expect(out).toContain("Resumed site");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args).toEqual(["site", root, store.profilesDir, STATE]);
    expect(spawned[0]?.env?.BTRIX_CRAWLER_VERSION).toBe("1.14.3");
    expect(runDirs()).toEqual(["site-20261217T023650"]);
    const marker = readOutcomeMarker(root);
    expect(marker?.kind).toBe("resuming");
    expect(marker?.dest).toBe("/out/site.wacz");
    expect(monitor.isStopping("site")).toBe(false);
  });

  it("offers the stopped run even after the store's config renamed its collection", async () => {
    stoppedRun("20261217T023650");
    writeConfig("site", "collection: renamed\nseeds: []\n");
    const out = said(await runSite());
    expect(out).toContain("Resume it");
    expect(out).toContain("config has changed");
    expect(spawned).toEqual([]);
  });

  it("will not resume while the monitor is still finishing the stop", async () => {
    const root = stoppedRun("20261217T023650");
    monitor.finishing = (r: string) => r === root;
    const out = said(await runSite({ mode: "resume" }));
    expect(out).toContain("still finishing its stop");
    expect(spawned).toEqual([]);
    expect(readOutcomeMarker(root)).toBeUndefined();
  });

  it("will not resume when the logs do not record a version", async () => {
    stoppedRun("20261217T023650", { banner: false });
    const out = said(await runSite({ mode: "resume" }));
    expect(out).toContain("version");
    expect(spawned).toEqual([]);
  });

  // The version is read from a log file and becomes an image tag.
  it("will not resume with a logged version that is not a plain image tag", async () => {
    stoppedRun("20261217T023650", { version: "1.14.3/../evil$(x)" });
    const out = said(await runSite({ mode: "resume" }));
    expect(out).toContain("not a crawler version");
    expect(spawned).toEqual([]);
  });

  it("says there is nothing to resume, and starts nothing", async () => {
    const out = said(await runSite({ mode: "resume" }));
    expect(out).toBe("site has no stopped crawl to resume.");
    expect(spawned).toEqual([]);
    expect(runDirs()).toEqual([]);
  });

  it("starts over on request, leaving the stopped run alone", async () => {
    const root = stoppedRun("20261217T023650");
    const out = said(await runSite({ mode: "fresh" }));
    expect(out).toContain("Started site");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args).toHaveLength(3);
    expect(spawned[0]?.env).toBeUndefined();
    expect(runDirs()).toHaveLength(2);
    expect(readOutcomeMarker(root)).toBeUndefined();
    expect(fs.existsSync(path.join(root, STATE))).toBe(true);
  });

  it("clears a stale stop flag when it starts a fresh container", async () => {
    monitor.requestStop("site");
    await runSite();
    expect(monitor.isStopping("site")).toBe(false);
  });
});

/**
 * The startup wait on a resume, read through the real tailer. The stopped
 * run's logs already report pages, so "the logs show progress" is not proof the
 * resumed container exists; only the engine is faked here.
 */
describe("btrix_run resume startup", () => {
  const STATE = "collections/exp/crawls/20261217023801053-x-exp.yaml";
  const line = (context: string, message: string, details: object = {}) =>
    JSON.stringify({ timestamp: "2026-12-17T02:38:00.000Z", logLevel: "info", context, message, details });
  const stateText =
    "state:\n  finished:\n    - a\n  queued:\n    - '{\"url\":\"http://x/p\"}'\n  pending: []\n  failed: []\n";

  let live: CrawlMonitor;
  let launched: boolean;
  let containerUp: boolean;
  let root: string;

  beforeEach(() => {
    writeConfig("site", "collection: exp\nseeds: []\n");
    root = path.join(store.runsDir, "site-20261217T023650");
    fs.mkdirSync(path.join(root, "collections/exp/logs"), { recursive: true });
    fs.mkdirSync(path.join(root, "collections/exp/crawls"), { recursive: true });
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.writeFileSync(path.join(root, "config/site.yaml"), "collection: exp\nseeds: []\n");
    fs.writeFileSync(
      path.join(root, "collections/exp/logs/20261217023650709.log"),
      [
        line("general", "Browsertrix-Crawler 1.14.3 (with warcio.js 2.4.7)"),
        line("crawlStatus", "Crawl statistics", { crawled: 13, total: 16 }),
        line("general", "Crawler interrupted: (reason: 6), gracefully finishing current pages"),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(path.join(root, STATE), stateText);
    launched = false;
    containerUp = false;
    live = new CrawlMonitor({ isCrawlRunning: async () => launched && containerUp });
  });

  afterEach(() => live.dispose());

  const toolsWith = (spawnRunner: (args: string[]) => { unref(): void; on(e: "exit", l: (c: number | null, s: NodeJS.Signals | null) => void): unknown }) =>
    createTools(live, () => store, undefined, undefined, undefined, {
      engineStatus: async () => ({ usable: true, bin: "docker" }),
      isCrawlRunning: async () => launched && containerUp,
      spawnRunner: (args) => {
        launched = true;
        return spawnRunner(args);
      },
    });
  const resume = (t: ReturnType<typeof createTools>) =>
    run(t.find((x) => x.name === "btrix_run")!, { config: "site", mode: "resume" });
  /** A runner that fails before any container comes up, as a failed image pull does. */
  const failing = () => ({ unref: () => undefined, on: (_e: "exit", l: (c: number | null, s: NodeJS.Signals | null) => void) => l(125, null) });

  it("reports a failed launch, naming the pinned version, instead of claiming it resumed", async () => {
    const out = said(await resume(toolsWith(failing)));
    expect(out).not.toContain("Resumed");
    expect(out).toContain("exited with code 125");
    expect(out).toContain("1.14.3");
    // Not left watched, or a retry would be told the stop is still finishing.
    expect(live.finishing(root)).toBe(false);
    expect(live.watched()).toEqual([]);
  });

  it("reports a state file that vanished before the runner read it", async () => {
    const out = said(
      await resume(
        toolsWith(() => {
          fs.rmSync(path.join(root, STATE));
          return failing();
        }),
      ),
    );
    expect(out).not.toContain("Resumed");
    expect(out).toContain("1.14.3");
  });

  it("says it resumed once the new run's container and log are there", async () => {
    const out = said(
      await resume(
        toolsWith(() => {
          containerUp = true;
          fs.writeFileSync(
            path.join(root, "collections/exp/logs/20261217040000000.log"),
            [
              line("general", "Browsertrix-Crawler 1.14.3 (with warcio.js 2.4.7)"),
              line("crawlStatus", "Crawl statistics", { crawled: 13, total: 16 }),
            ].join("\n") + "\n",
          );
          return { unref: () => undefined, on: () => undefined };
        }),
      ),
    );
    expect(out).toContain("Resumed site");
  });
});
