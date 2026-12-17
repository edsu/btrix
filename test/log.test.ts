import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { emptyFacts, foldLine, foldLines, parseInterruptReason } from "../src/log.ts";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8").split("\n");

describe("foldLines over real crawl logs", () => {
  it("reads counts, version and phase from a completed crawl", () => {
    const f = foldLines(fixture("complete-with-behavior.log"));
    expect(f.crawled).toBe(1);
    expect(f.total).toBe(1);
    expect(f.failed).toBe(0);
    expect(f.pagesFinished).toBe(1);
    expect(f.version).toBe("1.14.3");
    // The log ends at WACZ generation; only a WACZ on disk means "done".
    expect(f.phase).toBe("generating-wacz");
    expect(f.lastPageFinishedAt).toBeTypeOf("string");
  });

  it("counts warnings and keeps the last problem", () => {
    const f = foldLines(fixture("complete-slow-page.log"));
    expect(f.warnings).toBe(2);
    expect(f.lastProblem).toBe("Skipping behaviors for slow page");
    expect(f.errors).toBe(0);
  });
});

describe("rate-limit counting", () => {
  // progress.sh tested `"rate limited" in line` against the whole raw JSON
  // line, so any URL or nested blob containing that text inflated the count.
  it("ignores the phrase outside the message field", () => {
    const line = JSON.stringify({
      timestamp: "2026-09-13T00:00:00.000Z",
      logLevel: "info",
      context: "worker",
      message: "Starting page",
      details: { page: "https://example.org/how-we-got-rate-limited-by-a-cdn" },
    });
    expect(foldLine(emptyFacts(), line).rateLimited).toBe(0);
  });

  it("counts it in the message field", () => {
    const line = JSON.stringify({
      timestamp: "2026-09-13T00:00:01.000Z",
      logLevel: "warn",
      context: "fetch",
      message: "Rate limited, retrying",
    });
    const f = foldLine(emptyFacts(), line);
    expect(f.rateLimited).toBe(1);
    expect(f.warnings).toBe(1);
  });
});

describe("robustness", () => {
  it("extracts pending pages from their nested JSON strings", () => {
    const line = JSON.stringify({
      context: "crawlStatus",
      message: "Crawl statistics",
      details: {
        crawled: 3,
        total: 9,
        pendingPages: [JSON.stringify({ url: "https://example.org/a", started: "2026-09-13T00:00:00.000Z" })],
      },
    });
    const f = foldLine(emptyFacts(), line);
    expect(f.pending).toBe(0);
    expect(f.pendingPages).toEqual([{ url: "https://example.org/a", started: "2026-09-13T00:00:00.000Z" }]);
  });

  it("ignores torn and empty lines, as happens while the crawler is writing", () => {
    const f = emptyFacts();
    foldLine(f, '{"context":"crawlStatus","details":{"crawled":2,"tot');
    foldLine(f, "");
    foldLine(f, "   ");
    expect(f.crawled).toBe(0);
    expect(f.phase).toBe("starting");
  });

  it("keeps the last statistics line when several appear", () => {
    const mk = (crawled: number, total: number) =>
      JSON.stringify({ context: "crawlStatus", message: "Crawl statistics", details: { crawled, total } });
    const f = foldLines([mk(1, 10), mk(4, 12), mk(7, 12)]);
    expect(f.crawled).toBe(7);
    expect(f.total).toBe(12);
    expect(f.phase).toBe("crawling");
  });
});

describe("noise observed in a real run", () => {
  // Every run emits these two before the crawler's own state store is up.
  // Counting them made a healthy crawl report "last problem: Waiting for
  // redis…", which reads as a fault.
  const REDIS_CHATTER = [
    JSON.stringify({
      timestamp: "2026-09-13T11:36:02.130Z",
      logLevel: "warn",
      context: "redis",
      message: "ioredis error",
      details: { error: "[ioredis] Unhandled error event:" },
    }),
    JSON.stringify({
      timestamp: "2026-09-13T11:36:02.130Z",
      logLevel: "warn",
      context: "state",
      message: "Waiting for redis at redis://localhost:6379/0",
      details: {},
    }),
  ];

  it("does not report startup redis chatter as a problem", () => {
    const f = foldLines(REDIS_CHATTER);
    expect(f.warnings).toBe(0);
    expect(f.lastProblem).toBeUndefined();
  });

  it("still reports redis trouble once the crawl is under way", () => {
    const f = foldLines([
      JSON.stringify({ context: "crawlStatus", message: "Crawl statistics", details: { crawled: 1, total: 4 } }),
      ...REDIS_CHATTER,
    ]);
    expect(f.warnings).toBe(2);
    expect(f.lastProblem).toContain("Waiting for redis");
  });

  it("records a hit page limit, which makes a crawl truncated rather than complete", () => {
    const line = (hit: boolean) =>
      JSON.stringify({
        context: "crawlStatus",
        message: "Crawl statistics",
        details: { crawled: 3, total: 3, limit: { max: 3, hit } },
      });
    expect(foldLines([line(false)]).limitHit).toBe(false);
    const f = foldLines([line(false), line(true)]);
    expect(f.limitHit).toBe(true);
    expect(f.pageLimit).toBe(3);
  });

  it("treats an unlimited page limit as no limit", () => {
    const f = foldLines([
      JSON.stringify({ context: "crawlStatus", message: "Crawl statistics", details: { crawled: 1, total: 1, limit: { max: 0, hit: false } } }),
    ]);
    expect(f.pageLimit).toBeUndefined();
    expect(f.limitHit).toBe(false);
  });
});

describe("interrupted and resumed runs", () => {
  const ev = (o: object) => JSON.stringify(o);
  const INTERRUPT = "Crawler interrupted: (reason: 6), gracefully finishing current pages";
  const BANNER = "Browsertrix-Crawler 1.9.0 (with warcio.js 2.4.4)";

  it("records why the crawl was interrupted", () => {
    const f = foldLines([ev({ context: "general", message: INTERRUPT })]);
    expect(f.interruptReason).toBe(6);
  });

  it("starts a resumed run's phase and interrupt reason afresh", () => {
    const f = foldLines([
      ev({ context: "general", message: BANNER }),
      ev({ context: "general", message: INTERRUPT }),
      ev({ context: "general", message: "Generating WACZ" }),
      ev({ context: "general", message: BANNER }),
      ev({ context: "crawlStatus", message: "Crawl statistics", details: { crawled: 13, total: 16 } }),
    ]);
    expect(f.phase).toBe("crawling");
    expect(f.interruptReason).toBeUndefined();
    expect(f.crawled).toBe(13);
  });

  it("clears the stopped run's limit hit and last page time at the banner", () => {
    const f = foldLines([
      ev({ context: "crawlStatus", message: "Crawl statistics", details: { crawled: 5, total: 9, limit: { max: 5, hit: true } } }),
      ev({ timestamp: "2026-01-01T00:00:00.000Z", context: "pageStatus", message: "Page Finished" }),
    ]);
    expect(f.limitHit).toBe(true);
    expect(f.lastPageFinishedAt).toBeTypeOf("string");
    foldLine(f, ev({ context: "general", message: BANNER }));
    expect(f.limitHit).toBe(false);
    expect(f.lastPageFinishedAt).toBeUndefined();
  });

  it("parses the reason from a bare message", () => {
    expect(parseInterruptReason(INTERRUPT)).toBe(6);
    expect(parseInterruptReason("Crawling done")).toBeUndefined();
  });
});
