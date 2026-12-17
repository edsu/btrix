/**
 * Container engine detection and live-container lookup.
 *
 * Knowing which containers are running is what turns the old plugin's guess —
 * "a `crawling` state whose config you don't recognize may be a leftover
 * container still running" — into a fact.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const IMAGE = "webrecorder/browsertrix-crawler";

let cached: string | undefined | null = null;

/** Forget the detected engine. For tests, which vary the environment. */
export function resetEngineCache(): void {
  cached = null;
}

/**
 * Prefer podman, fall back to docker, matching the plugin's runner.
 *
 * `BTRIX_ENGINE` overrides the search the way `BTRIX_CHROME` overrides the
 * browser one: a binary name uses that engine and nothing else, and `none`
 * asserts there is no engine at all.
 *
 * `none` exists because detection is not free. Every container lookup shells
 * out, and on a loaded CI runner a single `docker ps` takes seconds -- enough
 * to push tests that only ever assert "nothing is running" past their timeout,
 * intermittently and for no useful reason. Saying so up front is both faster
 * and more honest than discovering it per call.
 */
export async function engine(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (cached !== null) return cached ?? undefined;
  const override = env.BTRIX_ENGINE?.trim();
  if (override === "none") {
    cached = undefined;
    return undefined;
  }
  for (const candidate of override ? [override] : ["podman", "docker"]) {
    try {
      await exec(candidate, ["--version"], { timeout: 5_000 });
      cached = candidate;
      return candidate;
    } catch {
      // try the next one
    }
  }
  cached = undefined;
  return undefined;
}

export interface RunningCrawl {
  id: string;
  /**
   * Config name: the `btrix.config` label when the container has one, else
   * recovered from `--config /crawls/config/<name>.yaml`.
   */
  config?: string;
}

/**
 * The config name a crawler container is crawling.
 *
 * The label comes first because a resumed crawl is started with the crawler's
 * saved state file (`--config /crawls/collections/<coll>/crawls/<ts>-<id>.yaml`),
 * which has no config name in its path. The command is the fallback for
 * containers started before labels existed. `labels` is whatever `{{.Labels}}`
 * rendered: docker gives `k=v,k2=v2`, podman gives `map[k:v k2:v2]`, hence
 * `=` or `:`.
 */
export function configFromContainer(command: string, labels: string): string | undefined {
  return (
    // Anchored at a label boundary (start, a separator, or podman's "map["),
    // so a key that merely ends in "btrix.config" is not taken for ours.
    /(?:^|[,[ ])btrix\.config[=:]([A-Za-z0-9._-]+)/.exec(labels)?.[1] ??
    /config\/([^/\s"']+?)\.ya?ml/.exec(command)?.[1]
  );
}

/**
 * Whether an image column names the crawler image, whatever tag it carries.
 *
 * `--filter ancestor=<name>` cannot answer this: an untagged ancestor matches
 * only `:latest`, so every container started with `BTRIX_CRAWLER_VERSION`
 * pinned — which all three scripts honour — looked like no container at all.
 * Podman also reports fully-qualified names, hence the suffix match rather
 * than equality.
 */
export function isCrawlerImage(image: string): boolean {
  const repo = image
    .trim()
    .replace(/@sha256:[0-9a-f]+$/i, "")
    .replace(/:[^:/]+$/, "");
  return repo === IMAGE || repo.endsWith(`/${IMAGE}`);
}

/**
 * Running containers built from the crawler image, with the command each was
 * started with.
 *
 * `ok` is false when the engine could not be asked at all. Callers about to
 * act irreversibly on "nothing is running" need to tell that apart from an
 * engine that answered and listed nothing.
 *
 * `--no-trunc` matters: docker truncates the command column by default, which
 * would cut off the config path we parse the name out of.
 */
async function crawlerContainers(): Promise<{ ok: boolean; rows: { id: string; command: string; labels: string }[] }> {
  const bin = await engine();
  // No engine is a definite answer, not a failed one: with nothing to run
  // containers there are certainly none running.
  if (!bin) return { ok: true, rows: [] };
  try {
    const { stdout } = await exec(bin, ["ps", "--no-trunc", "--format", "{{.ID}}\t{{.Image}}\t{{.Command}}\t{{.Labels}}"], {
      timeout: 10_000,
    });
    const rows = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [id = "", image = "", command = "", labels = ""] = line.split("\t");
        return { id, image, command, labels };
      })
      .filter((r) => r.id && isCrawlerImage(r.image))
      .map(({ id, command, labels }) => ({ id, command, labels }));
    return { ok: true, rows };
  } catch {
    return { ok: false, rows: [] };
  }
}

/**
 * Crawler containers currently running, with the config each one is crawling,
 * and whether the engine could be asked at all.
 */
export async function crawlLookup(): Promise<{ ok: boolean; crawls: RunningCrawl[] }> {
  const { ok, rows } = await crawlerContainers();
  const crawls = rows
    // create-login-profile shares the image but is not a crawl.
    .filter((r) => !r.command.includes("create-login-profile"))
    .map((r) => ({ id: r.id, config: configFromContainer(r.command, r.labels) }));
  return { ok, crawls };
}

/** As `crawlLookup`, for callers that treat "could not ask" as "none". */
export async function runningCrawls(): Promise<RunningCrawl[]> {
  return (await crawlLookup()).crawls;
}

/**
 * Profile-capture containers, which run `create-login-profile` rather than
 * `crawl`. Detected separately so a login session in progress is visible and a
 * second one cannot be started over the top of it.
 */
export async function runningProfileCaptures(): Promise<{ id: string; filename?: string }[]> {
  const { rows } = await crawlerContainers();
  return rows
    .filter((r) => r.command.includes("create-login-profile"))
    .map((r) => ({ id: r.id, filename: /profiles\/([^/\s"']+?)\.tar\.gz/.exec(r.command)?.[1] }));
}

/** Tri-state: `undefined` when the engine could not be asked. */
export async function isCrawlRunning(name: string): Promise<boolean | undefined> {
  const { ok, crawls } = await crawlLookup();
  if (!ok) return undefined;
  return crawls.some((c) => c.config === name);
}

/**
 * Stop containers by id, with `stop` rather than `kill`.
 *
 * `kill` sends SIGKILL, which would cut the crawler off mid-write and can leave
 * a WARC truncated. `stop` sends SIGTERM first and only escalates after the
 * grace period, giving it a chance to close its files, so a stopped crawl still
 * has usable output.
 */
export async function stopContainers(ids: string[], graceSeconds = 30): Promise<number> {
  const bin = await engine();
  if (!bin || !ids.length) return 0;
  let stopped = 0;
  for (const id of ids) {
    try {
      await exec(bin, ["stop", "-t", String(graceSeconds), id], { timeout: (graceSeconds + 15) * 1000 });
      stopped++;
    } catch {
      // Already gone, or not ours to stop.
    }
  }
  return stopped;
}

/** Kept for the abort-before-anything-is-written case. */
export async function killContainers(ids: string[]): Promise<number> {
  const bin = await engine();
  if (!bin || !ids.length) return 0;
  let killed = 0;
  for (const id of ids) {
    try {
      await exec(bin, ["kill", id], { timeout: 15_000 });
      killed++;
    } catch {
      // Already gone, or not ours to kill.
    }
  }
  return killed;
}

/**
 * The engine calls `stopCrawl` makes, replaceable so tests can prove which
 * signal is sent without any chance of reaching a real container.
 */
export interface StopIo {
  bin?: () => Promise<string | undefined>;
  crawls?: () => Promise<RunningCrawl[]>;
  run?: (bin: string, args: string[]) => Promise<unknown>;
}

/**
 * Ask the crawl for `name` to stop: one SIGTERM, and return at once.
 *
 * `docker stop -t N` follows SIGTERM with SIGKILL, and on a big crawl that kill
 * can land before the crawler has saved its state -- the state a resume reads.
 * So there is no deadline here: the crawler takes as long as it needs, and the
 * monitor shows `stopping…` until the container exits. Returns how many
 * containers were signalled.
 */
export async function stopCrawl(name: string, io: StopIo = {}): Promise<number> {
  const bin = await (io.bin ?? engine)();
  if (!bin) return 0;
  const ids = (await (io.crawls ?? runningCrawls)()).filter((c) => c.config === name).map((c) => c.id);
  const run = io.run ?? ((b: string, args: string[]) => exec(b, args, { timeout: 15_000 }));
  let signalled = 0;
  for (const id of ids) {
    try {
      await run(bin, ["kill", "--signal", "SIGTERM", id]);
      signalled++;
    } catch {
      // Already gone, or not ours to signal.
    }
  }
  return signalled;
}

/** Engine availability, for telling the user at startup rather than mid-pull. */
export interface EngineStatus {
  /** The binary found, if any. */
  bin?: string;
  /** Whether it answers, i.e. the daemon is actually up. */
  usable: boolean;
  problem?: string;
}

export async function engineStatus(): Promise<EngineStatus> {
  const bin = await engine();
  if (!bin) {
    return {
      usable: false,
      problem:
        "No docker or podman found. Browsertrix Crawler runs in a container, so btrix cannot crawl without one. " +
        "Install Docker Desktop (https://docs.docker.com/get-docker/) or podman, then restart btrix.",
    };
  }
  try {
    // `info` needs the daemon, unlike `--version`, which only needs the client.
    await exec(bin, ["info", "--format", "{{.ServerVersion}}"], { timeout: 20_000 });
    return { bin, usable: true };
  } catch {
    return {
      bin,
      usable: false,
      problem: `${bin} is installed but not responding — its daemon is probably not running. Start ${
        bin === "docker" ? "Docker Desktop" : "the podman machine"
      } and try again.`,
    };
  }
}
