/**
 * Recognising the crawler image.
 *
 * This used to be `docker ps --filter ancestor=webrecorder/browsertrix-crawler`,
 * which matches only `:latest` — so with BTRIX_CRAWLER_VERSION pinned, every
 * running crawl was invisible: no duplicate-crawl guard, `btrix_stop` claiming
 * nothing was running, and a live crawl treated as finished.
 */

import { afterEach, describe, expect, it } from "vitest";
import { configFromContainer, engine, isCrawlerImage, resetEngineCache, stopCrawl } from "../src/engine.ts";

describe("isCrawlerImage", () => {
  it("matches the image whatever tag it carries", () => {
    expect(isCrawlerImage("webrecorder/browsertrix-crawler")).toBe(true);
    expect(isCrawlerImage("webrecorder/browsertrix-crawler:latest")).toBe(true);
    expect(isCrawlerImage("webrecorder/browsertrix-crawler:1.14.4")).toBe(true);
    expect(isCrawlerImage("webrecorder/browsertrix-crawler:v1.7.0-beta.1")).toBe(true);
  });

  it("matches the fully-qualified names podman reports", () => {
    expect(isCrawlerImage("docker.io/webrecorder/browsertrix-crawler:1.14.4")).toBe(true);
    expect(isCrawlerImage("docker.io/webrecorder/browsertrix-crawler")).toBe(true);
  });

  it("matches a digest pin", () => {
    expect(isCrawlerImage("webrecorder/browsertrix-crawler@sha256:" + "a".repeat(64))).toBe(true);
  });

  it("does not match other images", () => {
    expect(isCrawlerImage("webrecorder/browsertrix-crawler-other:latest")).toBe(false);
    expect(isCrawlerImage("someoneelse/browsertrix-crawler:latest")).toBe(false);
    expect(isCrawlerImage("postgres:16")).toBe(false);
    expect(isCrawlerImage("")).toBe(false);
  });
});

/**
 * The `BTRIX_ENGINE` override.
 *
 * `none` is the one that earns its keep. Detection shells out, and on a loaded
 * CI runner a `docker ps` costs seconds -- which timed out three tests that
 * only ever assert "nothing is running". The suite does not need an engine, so
 * it says so rather than paying to find out.
 */
describe("engine override", () => {
  afterEach(() => {
    resetEngineCache();
  });

  it("reports no engine when told there is none, without probing", async () => {
    // Nothing to spy on: any probe at all would have to spawn a process, and
    // a bogus binary name proves no spawn happened -- a probe would have
    // tried it and failed the same way, so the name must never be reached.
    expect(await engine({ BTRIX_ENGINE: "none" })).toBeUndefined();
  });

  it("uses only the engine it is given", async () => {
    // A name that cannot exist: if the podman/docker fallback still ran, a
    // machine with either installed would return one of them instead.
    expect(await engine({ BTRIX_ENGINE: "definitely-not-an-engine-xyz" })).toBeUndefined();
  });

  it("falls back to detection when unset", async () => {
    // Whatever this machine has, or nothing. The assertion is only that an
    // empty environment does not take the override path.
    const found = await engine({});
    expect(found === undefined || found === "podman" || found === "docker").toBe(true);
    // Detection really runs here: podman then docker, each allowed 5s. That
    // is up to 10s by design, and vitest's default 5s failed it on slow
    // Ubuntu runners while the code was doing exactly what it should.
  }, 15_000);
});

describe("configFromContainer", () => {
  const resumed = "crawl --config /crawls/collections/site/crawls/20261217023801053-abc-site.yaml";
  it("reads docker's label format", () => {
    expect(configFromContainer(resumed, "btrix.config=site,other=x")).toBe("site");
  });
  it("reads podman's label format", () => {
    expect(configFromContainer(resumed, "map[btrix.config:site other:x]")).toBe("site");
  });
  it("falls back to the config path for containers started without a label", () => {
    expect(configFromContainer("crawl --config /crawls/config/site.yaml", "")).toBe("site");
  });
  it("finds nothing in a resumed crawl without a label", () => {
    expect(configFromContainer(resumed, "")).toBeUndefined();
  });
  // Only the key itself: another label whose name ends in "btrix.config" must
  // not be read as ours.
  it("does not read a label whose key merely ends in btrix.config", () => {
    expect(configFromContainer(resumed, "other.btrix.config=evil")).toBeUndefined();
    expect(configFromContainer(resumed, "map[xbtrix.config:evil]")).toBeUndefined();
    expect(configFromContainer(resumed, "a=1,btrix.config=site")).toBe("site");
    expect(configFromContainer(resumed, "map[a:1 btrix.config:site]")).toBe("site");
    expect(configFromContainer(resumed, "btrix.config=site")).toBe("site");
  });
});

/**
 * Stopping is one SIGTERM and no wait. `docker stop -t 30` follows SIGTERM with
 * SIGKILL, and that kill can land before the crawler has saved its state, which
 * is the state a resume needs. These tests hand `stopCrawl` fakes for the
 * engine, so none of them can touch a real container.
 */
describe("stopCrawl", () => {
  const fake = (crawls: { id: string; config?: string }[]) => {
    const calls: [string, string[]][] = [];
    return {
      calls,
      io: {
        bin: async () => "fake-engine",
        crawls: async () => crawls,
        run: async (bin: string, args: string[]) => {
          calls.push([bin, args]);
        },
      },
    };
  };

  it("sends SIGTERM with kill, and never stop or a bare kill", async () => {
    const { calls, io } = fake([{ id: "abc", config: "site" }]);
    expect(await stopCrawl("site", io)).toBe(1);
    expect(calls).toEqual([["fake-engine", ["kill", "--signal", "SIGTERM", "abc"]]]);
  });

  it("signals only the containers crawling that config", async () => {
    const { calls, io } = fake([
      { id: "a", config: "site" },
      { id: "b", config: "other" },
      { id: "c", config: "site" },
    ]);
    expect(await stopCrawl("site", io)).toBe(2);
    expect(calls.map(([, a]) => a[3])).toEqual(["a", "c"]);
  });

  it("counts only the containers that took the signal", async () => {
    const { io } = fake([{ id: "a", config: "site" }]);
    expect(
      await stopCrawl("site", {
        ...io,
        run: async () => {
          throw new Error("no such container");
        },
      }),
    ).toBe(0);
  });

  it("does nothing without an engine", async () => {
    const { calls, io } = fake([{ id: "a", config: "site" }]);
    expect(await stopCrawl("site", { ...io, bin: async () => undefined })).toBe(0);
    expect(calls).toEqual([]);
  });
});
