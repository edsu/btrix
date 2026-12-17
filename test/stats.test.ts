import { describe, expect, it } from "vitest";
import { emptyFacts, foldLines, type LogFacts } from "../src/log.ts";
import { deriveState } from "../src/stats.ts";

const facts = (over: Partial<LogFacts> = {}): LogFacts => ({ ...emptyFacts(), ...over });

describe("deriveState", () => {
  it("calls it done only when a WACZ exists", () => {
    expect(deriveState({ facts: facts({ phase: "generating-wacz" }), wacz: true, containerRunning: false, resumable: false })).toBe(
      "done",
    );
    expect(deriveState({ facts: facts({ phase: "generating-wacz" }), wacz: false, containerRunning: true, resumable: false })).toBe(
      "generating-wacz",
    );
  });

  it("distinguishes a crawl that died from one that simply wrote no WACZ", () => {
    // The old plugin folded both of these into `done*`.
    expect(deriveState({ facts: facts({ phase: "post-crawl", crawled: 9 }), wacz: false, containerRunning: false, resumable: false })).toBe(
      "stopped",
    );
    expect(deriveState({ facts: facts({ phase: "crawling", crawled: 4 }), wacz: false, containerRunning: false, resumable: false })).toBe(
      "stopped",
    );
  });

  it("reports crawling only while a container is alive", () => {
    expect(deriveState({ facts: facts({ phase: "crawling", crawled: 4 }), wacz: false, containerRunning: true, resumable: false })).toBe(
      "crawling",
    );
    expect(deriveState({ facts: facts(), wacz: false, containerRunning: true, resumable: false })).toBe("no-stats");
    expect(deriveState({ facts: facts(), wacz: false, containerRunning: false, resumable: false })).toBe("no-stats");
  });

  it("treats a real finished crawl as stopped until its WACZ lands", () => {
    const f = foldLines([
      JSON.stringify({ context: "crawlStatus", message: "Crawl statistics", details: { crawled: 1, total: 1 } }),
      JSON.stringify({ context: "general", message: "Crawling done" }),
      JSON.stringify({ context: "general", message: "Generating WACZ" }),
    ]);
    expect(deriveState({ facts: f, wacz: false, containerRunning: true, resumable: false })).toBe("generating-wacz");
    expect(deriveState({ facts: f, wacz: true, containerRunning: false, resumable: false })).toBe("done");
  });
});

describe("deriveState resumable", () => {
  it("prefers resumable over done when nothing is running", () => {
    expect(
      deriveState({ facts: facts({ crawled: 4 }), wacz: true, containerRunning: false, resumable: true }),
    ).toBe("resumable");
  });

  it("lets a running container win over everything else", () => {
    expect(
      deriveState({
        facts: facts({ phase: "crawling", crawled: 4 }),
        wacz: true,
        containerRunning: true,
        resumable: true,
      }),
    ).toBe("crawling");
  });
});

describe("a finished crawl does not read as an active one", () => {
  // Observed in use: a completed crawl sat in the widget reporting
  // "writing wacz — in progress" for the rest of the session.
  it("never reports an in-progress phase with nothing running", () => {
    for (const phase of ["generating-wacz", "post-crawl", "crawling"] as const) {
      const state = deriveState({
        facts: facts({ phase, crawled: 4, total: 4 }),
        wacz: false,
        containerRunning: false,
        resumable: false,
      });
      // The log's last line says where it got to, not what it is doing.
      expect(state).toBe("stopped");
    }
  });

  it("still reports progress while a container is alive", () => {
    expect(
      deriveState({ facts: facts({ phase: "generating-wacz", crawled: 4, total: 4 }), wacz: false, containerRunning: true, resumable: false }),
    ).toBe("generating-wacz");
    expect(
      deriveState({ facts: facts({ phase: "post-crawl", crawled: 4, total: 4 }), wacz: false, containerRunning: true, resumable: false }),
    ).toBe("post-crawl");
  });
});

describe("deriveState and the crawler's own limits", () => {
  // A crawl that hit sizeLimit or the failed-page limit writes a WACZ, but it
  // is not complete and a resume would stop again at once.
  it("calls a size- or failed-limit stop stopped, even with a WACZ", () => {
    for (const interruptReason of [1, 3]) {
      expect(
        deriveState({ facts: facts({ crawled: 4, interruptReason }), wacz: true, containerRunning: false, resumable: false }),
      ).toBe("stopped");
    }
    expect(
      deriveState({ facts: facts({ crawled: 4, interruptReason: 6 }), wacz: true, containerRunning: false, resumable: false }),
    ).toBe("done");
  });
});
