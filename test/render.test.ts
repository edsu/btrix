import * as fs from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  inventoryForModel,
  nextStepHint,
  overviewLines,
  plainTheme,
  renderForModel,
  renderInventory,
  renderWidget,
  startupLines,
  summaryHeadline,
  supportsUnicode,
  sweptNames,
} from "../src/render.ts";
import type { Outcome } from "../src/finish.ts";
import type { CrawlStats } from "../src/stats.ts";
import { humanBytes, humanDuration } from "../src/sizes.ts";

const stats = (over: Partial<CrawlStats> = {}): CrawlStats => ({
  name: "mysite",
  state: "crawling",
  phase: "crawling",
  containerRunning: true,
  containerKnown: true,
  crawled: 142,
  total: 201,
  failed: 0,
  excluded: 0,
  rateLimited: 0,
  limitHit: false,
  warnings: 0,
  errors: 0,
  pending: [],
  screencastPort: 9037,
  bytes: { archive: 880 * 1024 ** 2 },
  free: 12 * 1024 ** 3,
  discovering: false,
  windowMs: 60_000,
  ...over,
});

describe("renderWidget", () => {
  it("says stopping… while a requested stop has not yet exited", () => {
    const lines = renderWidget(stats({ stopping: true, containerRunning: true }), plainTheme).join("\n");
    expect(lines).toContain("stopping…");
  });

  it("does not say stopping once the container has gone", () => {
    const lines = renderWidget(stats({ stopping: true, containerRunning: false }), plainTheme).join("\n");
    expect(lines).not.toContain("stopping…");
  });

  it("states facts and never diagnoses a stall", () => {
    const lines = renderWidget(stats({ sinceLastPage: 4 * 60_000 }), plainTheme).join("\n");
    expect(lines).toContain("no new page 4m");
    expect(lines.toLowerCase()).not.toContain("stall");
    expect(lines.toLowerCase()).not.toContain("hung");
  });

  it("says when the total is still growing, so a falling percent makes sense", () => {
    expect(renderWidget(stats({ discovering: true }), plainTheme).join("\n")).toContain("still discovering");
    expect(renderWidget(stats({ discovering: false }), plainTheme).join("\n")).toContain("71%");
  });

  it("reports the browser profile apart from the archive", () => {
    const out = renderWidget(stats({ bytes: { archive: 1024 ** 3, profile: 300 * 1024 ** 2 } }), plainTheme).join("\n");
    expect(out).toContain("archive 1.0G");
    expect(out).toContain("profile 300M");
  });

  it("warns about the disk only when it is about to matter", () => {
    const soon = stats({ free: 500 * 1024 ** 2, bytesPerMin: 200 * 1024 ** 2, diskFullIn: 150_000 });
    expect(renderWidget(soon, plainTheme).join("\n")).toContain("full in ~2m");
    expect(renderWidget(stats({ diskFullIn: 40 * 24 * 3600_000 }), plainTheme).join("\n")).not.toContain("full in");
  });

  it("does not report rates for a crawl that is not running", () => {
    // A write rate for a dead crawl is a fact about the past dressed as the
    // present.
    const dead = stats({ state: "stopped", containerRunning: false, pagesPerMin: 3.2, bytesPerMin: 1.2 * 1024 ** 2 });
    const out = renderWidget(dead, plainTheme).join("\n");
    expect(out).not.toContain("/min");
    expect(renderForModel(dead)).not.toContain("pages/min");
    // And no disk ETA either, since nothing is filling it.
    expect(
      renderWidget(stats({ state: "stopped", containerRunning: false, diskFullIn: 120_000 }), plainTheme).join("\n"),
    ).not.toContain("full in");
  });

  it("shows both names when the collection differs from the config", () => {
    const diverged = stats({ name: "stanford-news", config: "sulnews" });
    expect(renderWidget(diverged, plainTheme).join("\n")).toContain("sulnews → stanford-news");
    expect(renderForModel(diverged)).toContain("sulnews → stanford-news");
    // No arrow when they agree.
    expect(renderWidget(stats({ name: "mysite", config: "mysite" }), plainTheme).join("\n")).not.toContain("→");
  });

  it("drops the screencast hint once the crawl is not running", () => {
    expect(renderWidget(stats(), plainTheme).join("\n")).toContain("screencast http://127.0.0.1:9037/");
    expect(renderWidget(stats({ state: "done", containerRunning: false }), plainTheme).join("\n")).not.toContain(
      "screencast",
    );
  });

  it("gives the screencast a row of its own", () => {
    const lines = renderWidget(stats(), plainTheme);
    const row = lines.find((l) => l.includes("screencast"));
    expect(row).toBe("      screencast http://127.0.0.1:9037/");
    // Nothing else shares the row, and the metrics keep theirs.
    expect(row).not.toContain("free");
    expect(lines.find((l) => l.includes("free"))).not.toContain("screencast");

    // It sits above `fetching`, which only appears with a page in flight.
    // Both indexes are checked present: findIndex returns -1 for a missing
    // row, and -1 is below every real index, so the ordering assertion alone
    // would still pass with the screencast row deleted outright.
    const withPage = renderWidget(stats({ pending: [{ url: "https://example.org/a" } as never] }), plainTheme);
    const cast = withPage.findIndex((l) => l.includes("screencast"));
    const fetching = withPage.findIndex((l) => l.includes("fetching"));
    expect(cast).toBeGreaterThanOrEqual(0);
    expect(fetching).toBeGreaterThanOrEqual(0);
    expect(cast).toBeLessThan(fetching);
  });

  it("keeps a busy crawl inside 80 columns, which is why the row exists", () => {
    // The default fixture is too thin to prove anything: its rows run 39, 29
    // and 39 columns, so the url would fit on the detail line there and this
    // guard would pass with the regression reintroduced. This is the crawl the
    // README prints -- sizes, a profile, free space, rate limiting, rates and
    // a page in flight -- where the detail line is 61 columns, 80 with the old
    // `· screencast :9037`, and 97 with the url spelled out inline.
    const busy = renderWidget(
      stats({
        name: "sulnews",
        rateLimited: 3,
        pagesPerMin: 3.2,
        bytesPerMin: 1.2 * 1024 ** 2,
        bytes: { archive: 880 * 1024 ** 2, profile: 300 * 1024 ** 2 },
        pending: [{ url: "https://library.stanford.edu/news/some-page" } as never],
      }),
      plainTheme,
    );
    expect(busy.some((l) => l.includes("screencast"))).toBe(true);
    for (const line of busy) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    // The detail row carries the metrics and leaves the url alone.
    const detail = busy.find((l) => l.includes("free"))!;
    expect(visibleWidth(detail)).toBe(61);
    expect(visibleWidth(detail) + " · screencast http://127.0.0.1:9037/".length).toBeGreaterThan(80);
  });

  it("offers no screencast when the run did not enable one", () => {
    // The hint used to be unconditional, which pointed at a dead port for
    // every config that leaves `screencastPort` out.
    const out = renderWidget(stats({ screencastPort: undefined }), plainTheme).join("\n");
    expect(out).not.toContain("screencast");
    expect(out).toContain("crawling");
  });

  it("reports the port the run actually used, not the template's", () => {
    expect(renderWidget(stats({ screencastPort: 9999 }), plainTheme).join("\n")).toContain(
      "screencast http://127.0.0.1:9999/",
    );
  });

  it("makes the screencast hint an OSC 8 link to the loopback screencast", () => {
    const line = renderWidget(stats({ screencastPort: 9999 }), plainTheme, { hyperlinks: true }).join("\n");
    // Opening sequence carries the url, and the link is closed again, or every
    // later cell on the row stays clickable.
    expect(line).toContain(`\u001b]8;;http://127.0.0.1:9999/\u001b\\`);
    // The url is the link text; the word labelling the row sits outside it, so
    // the closing sequence follows the url.
    expect(line).toContain(`http://127.0.0.1:9999/\u001b]8;;\u001b\\`);
    expect(line).toContain("screencast \u001b]8;;");
  });

  it("emits no escape sequences when the terminal will not honour them", () => {
    // screen, non-forwarding tmux, and `terminal.hyperlinks: false` all reach
    // here; the port must still be readable so /screencast remains usable.
    const plain = renderWidget(stats({ screencastPort: 9037 }), plainTheme).join("\n");
    expect(plain).toContain("screencast http://127.0.0.1:9037/");
    expect(plain).not.toContain("\u001b]8;;");
  });

  it("renders exactly what the README prints", () => {
    // The widget's shape is written out in three places: here, README.md, and
    // the mock on the landing page. This commit had to change all three, and
    // nothing in CI noticed when one lagged. Pinning the README to the real
    // output makes that copy answerable; docs/index.html stays by hand.
    const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const block = /```\n(btrix \u2502 crawling sulnews[\s\S]*?)```/.exec(readme)?.[1];
    expect(block, "README no longer contains the sulnews widget block").toBeDefined();

    const rendered = renderWidget(
      stats({
        name: "sulnews",
        crawled: 142,
        total: 201,
        rateLimited: 3,
        pagesPerMin: 3.2,
        bytesPerMin: 1.2 * 1024 ** 2,
        bytes: { archive: 880 * 1024 ** 2, profile: 300 * 1024 ** 2 },
        free: 12 * 1024 ** 3,
        pending: [{ url: "https://library.stanford.edu/news/some-page" } as never],
      }),
      plainTheme,
    ).join("\n");
    expect(rendered).toBe(block!.trimEnd());
  });

  it("keeps the link zero-width, so the clipped widget still fits", () => {
    const row = (hyperlinks: boolean) =>
      renderWidget(stats({ screencastPort: 9037 }), plainTheme, { hyperlinks }).find((l) => l.includes("screencast"))!;
    const linked = row(true);
    const plain = row(false);

    // Same columns on screen, more characters in the string: the escapes take
    // no width, which is what keeps the clipped widget from corrupting a frame.
    expect(visibleWidth(linked)).toBe(visibleWidth(plain));
    expect(linked.length).toBeGreaterThan(plain.length);
    expect(visibleWidth(linked)).toBe("      screencast http://127.0.0.1:9037/".length);
  });
});

describe("renderForModel", () => {
  it("carries the facts a diagnosis needs, compactly", () => {
    const out = renderForModel(
      stats({ rateLimited: 3, failed: 2, sinceLastPage: 300_000, pagesPerMin: 3.2, discovering: true }),
    );
    expect(out).toContain("mysite: crawling");
    expect(out).toContain("142/201 pages (total still growing)");
    expect(out).toContain("rate-limited 3");
    expect(out).toContain("failed 2");
    expect(out).toContain("last page completed 5m ago");
    expect(out.length).toBeLessThan(400);
  });

  it("explains an early exit rather than leaving the model to guess", () => {
    expect(renderForModel(stats({ state: "stopped", containerRunning: false }))).toContain("ended early");
    const resumable = renderForModel(stats({ state: "resumable", containerRunning: false }));
    expect(resumable).toContain("can be resumed");
    expect(resumable).toContain("partial");
    expect(renderForModel(stats({ state: "resumable", containerRunning: false, stoppedBy: "size-limit" }))).toContain(
      "size limit",
    );
    expect(renderForModel(stats({ state: "done", containerRunning: false, stoppedBy: "failed-limit" }))).toContain(
      "failed-page limit",
    );
  });

  // A size-limit stop still packages a WACZ. Saying "no wacz" beside "wacz at
  // …" left the model to pick which half to believe.
  it("does not deny a wacz that a stopped crawl did produce", () => {
    const out = renderForModel(
      stats({ state: "stopped", containerRunning: false, stoppedBy: "size-limit", waczPath: "/s/run/big.wacz" }),
    );
    expect(out).toContain("wacz at /s/run/big.wacz");
    expect(out).toContain("size limit");
    expect(out).not.toContain("no wacz");
  });

  it("flags rates derived from too little history", () => {
    expect(renderForModel(stats({ windowMs: 4_000, pagesPerMin: 60 }))).toContain("<30s of history");
  });
});

describe("formatting", () => {
  it("formats bytes like the scripts it replaces", () => {
    expect(humanBytes(0)).toBe("0B");
    expect(humanBytes(900)).toBe("900B");
    expect(humanBytes(1536)).toBe("1.5K");
    expect(humanBytes(880 * 1024 ** 2)).toBe("880M");
    expect(humanBytes(undefined)).toBe("-");
  });

  it("formats durations", () => {
    expect(humanDuration(45_000)).toBe("45s");
    expect(humanDuration(4 * 60_000)).toBe("4m");
    expect(humanDuration(2 * 3600_000 + 10 * 60_000)).toBe("2h10m");
    expect(humanDuration(3 * 24 * 3600_000)).toBe("3d");
    expect(humanDuration(undefined)).toBe("-");
  });
});

describe("startupLines", () => {
  const inv = (over: Record<string, any> = {}): any => ({
    store: { root: "/w/btrix" },
    configs: [{ name: "sulnews", collection: "stanford-news", behaviors: [], generateWacz: true, textToPages: true, path: "" }],
    runs: [],
    archives: [],
    failed: { count: 0 },
    profiles: [],
    free: 39 * 1024 ** 3,
    running: [],
    legacyCollections: [],
    neverRun: ["sulnews"],
    orphans: [],
    ...over,
  });
  const banner = (over: Record<string, any> = {}, invOver: Record<string, any> = {}) =>
    startupLines({ inv: inv(invOver), engine: { usable: true }, adopted: [], ...over }, plainTheme).join("\n");

  it("reports archives the startup sweep promoted, and stays quiet otherwise", () => {
    // A crawl that finished while btrix was closed appears in out/ without the
    // user ever seeing it finish, so the banner says so rather than letting an
    // archive turn up unexplained.
    expect(banner({ promoted: ["stanford-news.wacz"] })).toContain(
      "1 archive finished while btrix was closed, now in out/ — stanford-news.wacz",
    );
    expect(banner()).not.toContain("while btrix was closed");
  });

  // A sweep that settles a stopped crawl has not produced a finished archive.
  it("lists swept stopped crawls as stopped, not as finished", () => {
    const outcomes: Outcome[] = [
      { kind: "promoted", dest: "/s/out/done.wacz", message: "" },
      { kind: "promoted", resumable: true, dest: "/s/out/paused.wacz", message: "" },
      { kind: "promoted", stoppedBy: "size-limit", dest: "/s/out/big.wacz", message: "" },
      { kind: "failed", message: "" },
    ];
    const names = sweptNames(outcomes);
    expect(names.promoted).toEqual(["done.wacz"]);
    expect(names.stopped).toEqual(["paused.wacz (can resume)", "big.wacz (hit its size limit)"]);

    const out = banner(names);
    expect(out).toContain("1 archive finished while btrix was closed, now in out/ — done.wacz");
    expect(out).toContain("2 crawls stopped while btrix was closed — paused.wacz (can resume), big.wacz (hit its size limit)");
    expect(out).not.toMatch(/finished[^\n]*paused/);
  });

  it("greets, and says what this is", () => {
    const out = banner({ model: "store /w/btrix · anthropic/claude-opus-5" });
    expect(out).toContain("btrix");
    expect(out).toContain("high-fidelity web archives");
    expect(out).toContain("Browsertrix Crawler");
    // Nothing about the harness it happens to be built on.
    expect(out.toLowerCase()).not.toMatch(/\bpi\b/);
  });

  it("says where things are and what is here", () => {
    const out = banner({ model: "store /w/btrix · anthropic/claude-opus-5" });
    expect(out).toContain("/w/btrix");
    expect(out).toContain("39G free");
    expect(out).toContain("anthropic/claude-opus-5");
    expect(out).toContain("1 config");
  });

  it("pluralises properly", () => {
    const one = banner({}, { archives: [{ collection: "a", kind: "wacz", bytes: 1024, path: "" }], profiles: [{ name: "p" }] });
    expect(one).toContain("1 archive");
    expect(one).toContain("1 login profile");
    expect(one).not.toContain("(s)");

    const two = banner(
      {},
      {
        archives: [
          { collection: "a", kind: "wacz", bytes: 1024, path: "" },
          { collection: "b", kind: "wacz", bytes: 1024, path: "" },
        ],
      },
    );
    expect(two).toContain("2 archives");
  });

  it("leads with a missing container engine, since nothing works without one", () => {
    const out = startupLines(
      { inv: inv(), engine: { usable: false, problem: "No docker or podman found." }, adopted: [] },
      plainTheme,
    ).join("\n");
    expect(out).toContain("No docker or podman found.");
    // With no engine there is no point suggesting a crawl.
    expect(out).not.toContain("Ready to crawl");
  });

  it("mentions space quietly held by failed runs, and low disk", () => {
    const out = banner({}, { failed: { count: 3, bytes: 2.1 * 1024 ** 3 }, free: 2 * 1024 ** 3 });
    expect(out).toContain("3 failed runs holding 2.1G");
    expect(out).toContain("less than 5G free");
  });

  it("credits Webrecorder and links the collective", () => {
    // btrix is a front end; the crawler is their work.
    const out = banner();
    expect(out).toContain("Webrecorder builds the crawler");
    expect(out).toContain("https://opencollective.com/webrecorder");
  });

  it("falls back to plain characters when the locale is not utf-8", () => {
    // The wordmark is ASCII either way; the heart is not.
    expect(banner({ unicode: true })).toContain("♥ Webrecorder");
    const plain = banner({ unicode: false });
    expect(plain).toContain("<3 Webrecorder");
    expect(plain).not.toContain("♥");
  });

  it("stays short enough to read", () => {
    const out = startupLines({ inv: inv(), engine: { usable: true }, adopted: [] }, plainTheme);
    expect(out.length).toBeLessThanOrEqual(14);
  });
});

describe("overviewLines", () => {
  const cfg = (name: string, collection = name) => ({
    name,
    collection,
    behaviors: [],
    generateWacz: true,
    textToPages: true,
    path: "",
  });
  const inv = (over: Record<string, any> = {}): any => ({
    store: { root: "/w/btrix" },
    configs: [],
    runs: [],
    archives: [],
    failed: { count: 0 },
    profiles: [],
    running: [],
    legacyCollections: [],
    neverRun: [],
    orphans: [],
    ...over,
  });

  it("says nothing at all for an empty store", () => {
    expect(overviewLines(inv(), plainTheme)).toEqual([]);
  });

  it("shows one row per crawl, with state, counts and size", () => {
    const out = overviewLines(
      inv({
        configs: [cfg("sulnews", "stanford-news")],
        archives: [
          {
            collection: "stanford-news",
            kind: "wacz",
            bytes: 40 * 1024 ** 2,
            path: "",
            provenance: { pages: { crawled: 25, total: 25 } },
          },
        ],
      }),
      plainTheme,
    ).join("\n");
    // Both names, since a config and its collection can differ.
    expect(out).toContain("sulnews → stanford-news");
    expect(out).toContain("done");
    expect(out).toContain("25/25");
    expect(out).toContain("40M");
  });

  it("aligns the column after the state whatever the state label", () => {
    const out = overviewLines(
      inv({
        configs: [cfg("resum"), cfg("fin")],
        runs: [{ config: "resum", collection: "resum", root: "", stats: { crawled: 4, total: 9, state: "resumable" } }],
        archives: [{ collection: "fin", kind: "wacz", bytes: 10, path: "", provenance: { pages: { crawled: 7, total: 7 } } }],
      }),
      plainTheme,
    );
    const a = out.find((l) => l.includes("can resume"))!;
    const b = out.find((l) => l.includes("7/7"))!;
    expect(a.indexOf("4/9") + "4/9".length).toBe(b.indexOf("7/7") + "7/7".length);
  });

  it("orders by what you most likely want to see", () => {
    const rows = overviewLines(
      inv({
        configs: [cfg("live"), cfg("archived"), cfg("halted"), cfg("fresh")],
        running: ["live"],
        runs: [
          { config: "live", collection: "live", root: "", stats: { crawled: 1, total: 9, state: "crawling" } },
          { config: "halted", collection: "halted", root: "", stats: { crawled: 4, total: 9, state: "stopped" } },
        ],
        archives: [{ collection: "archived", kind: "wacz", bytes: 10, path: "" }],
        neverRun: ["fresh"],
      }),
      plainTheme,
    ).map((l) => l.trim().split(/\s+/)[0]);
    // Running, then finished, then ended without an archive, then not yet run.
    expect(rows).toEqual(["live", "archived", "halted", "fresh"]);
  });

  it("includes an archive whose config has gone", () => {
    const out = overviewLines(
      inv({ archives: [{ collection: "renamed", kind: "wacz", bytes: 1024, path: "" }] }),
      plainTheme,
    ).join("\n");
    expect(out).toContain("renamed");
    expect(out).toContain("no config");
  });

  it("caps the list and says how much it left out", () => {
    const out = overviewLines(inv({ configs: Array.from({ length: 9 }, (_, i) => cfg(`c${i}`)) }), plainTheme, 3);
    expect(out).toHaveLength(4);
    expect(out[3]).toContain("+6 more");
    expect(out[3]).toContain("/btrix");
  });

  it("leaves no trailing whitespace on a sparse row", () => {
    const out = overviewLines(inv({ configs: [cfg("fresh")], neverRun: ["fresh"] }), plainTheme);
    for (const line of out) expect(line).toBe(line.replace(/\s+$/, ""));
  });
});

describe("nextStepHint", () => {
  const base: any = { archives: [], neverRun: [], store: { root: "." } };

  it("invites a first crawl when there is nothing at all", () => {
    expect(nextStepHint(base, [])).toContain("Tell me a site to archive");
  });

  it("names a config that is ready to run", () => {
    expect(nextStepHint({ ...base, neverRun: ["sulnews"] }, [])).toContain('say "crawl sulnews"');
  });

  it("points at an archive once one exists", () => {
    expect(nextStepHint({ ...base, archives: [{ collection: "stanford-news" }] }, [])).toContain(
      'Say "replay stanford-news"',
    );
  });

  it("prefers telling you about a crawl in flight", () => {
    expect(nextStepHint({ ...base, neverRun: ["other"] }, ["sulnews"])).toContain("sulnews is still crawling");
  });
});

describe("supportsUnicode", () => {
  it("trusts a utf-8 locale and known terminals", () => {
    expect(supportsUnicode({ LANG: "en_US.UTF-8" })).toBe(true);
    expect(supportsUnicode({ LC_ALL: "C.utf8" })).toBe(true);
    expect(supportsUnicode({ TERM_PROGRAM: "vscode" })).toBe(true);
  });

  it("does not assume it otherwise", () => {
    expect(supportsUnicode({ LANG: "C" })).toBe(false);
    expect(supportsUnicode({})).toBe(false);
  });
});

describe("renderInventory archives", () => {
  const base: any = {
    store: { root: "/w/btrix" },
    configs: [],
    runs: [],
    failed: { count: 0, bytes: 0 },
    profiles: [],
    running: [],
    legacyCollections: [],
    neverRun: [],
    orphans: [],
  };
  const arch = (provenance: Record<string, unknown>) => ({
    collection: "c",
    kind: "wacz",
    bytes: 1024,
    path: "/w/btrix/out/c.wacz",
    provenance,
  });

  it("aligns the run columns for a resumable and a done run", () => {
    const run = (config: string, state: string, crawled: number) => ({
      config,
      collection: config,
      root: "",
      stats: { crawled, total: 0, state },
    });
    const out = renderInventory({ ...base, archives: [], runs: [run("a", "resumable", 11), run("b", "done", 22)] }, plainTheme);
    const a = out.find((l) => l.includes("can resume"))!;
    const b = out.find((l) => /\bdone\b/.test(l) && l.includes("22"))!;
    expect(a.indexOf("11")).toBe(b.indexOf("22"));
  });

  it("marks an archive made from a stopped crawl as partial", () => {
    const out = renderInventory({ ...base, archives: [arch({ partial: true })] }, plainTheme).join("\n");
    expect(out).toContain("(partial)");
  });

  it("says which limit stopped a partial archive", () => {
    const out = renderInventory({ ...base, archives: [arch({ partial: true, stoppedBy: "failed-limit" })] }, plainTheme).join("\n");
    expect(out).toContain("(partial: hit its failed-page limit)");
    expect(inventoryForModel({ ...base, archives: [arch({ partial: true, stoppedBy: "size-limit" })] })).toContain(
      "(partial: hit its size limit)",
    );
    expect(inventoryForModel({ ...base, archives: [arch({ partial: true })] })).toContain("(partial)");
  });

  it("does not mark a complete archive", () => {
    const out = renderInventory({ ...base, archives: [arch({ pages: { crawled: 3, total: 3 } })] }, plainTheme).join("\n");
    expect(out).not.toContain("(partial)");
  });
});

describe("summaryHeadline", () => {
  const o = (over: Partial<Outcome>): Outcome => ({ kind: "promoted", message: "", ...over });
  it("calls a stopped crawl stopped, in the warning colour", () => {
    expect(summaryHeadline(o({ resumable: true }))).toEqual({ colour: "warning", text: "⚠ crawl stopped · can resume" });
    expect(summaryHeadline(o({ kind: "stopped", resumable: true }))).toEqual({
      colour: "warning",
      text: "⚠ crawl stopped · can resume",
    });
    expect(summaryHeadline(o({ stoppedBy: "size-limit" }))).toEqual({
      colour: "warning",
      text: "⚠ crawl stopped · hit its size limit",
    });
  });
  it("keeps finished and failed as they were", () => {
    expect(summaryHeadline(o({}))).toEqual({ colour: "success", text: "✓ crawl finished" });
    expect(summaryHeadline(o({ kind: "failed" }))).toEqual({ colour: "warning", text: "⚠ crawl ended early" });
    expect(summaryHeadline(undefined)).toEqual({ colour: "success", text: "✓ crawl finished" });
  });
});
