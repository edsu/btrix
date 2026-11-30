/**
 * Discarding everything one config produced.
 *
 * For a crawl that was a mistake -- the wrong site, say -- where nothing it
 * made is worth keeping. That is a different job from btrix_clean, which
 * reclaims space and promises never to touch archives or configs; folding
 * this into it would make that promise conditional. So this is its own step,
 * scoped to one name, and the tool always has the user confirm the list.
 *
 * What belongs to a config is decided exactly, never by prefix: `runsFor`
 * matches `<name>-`, which for `news` would also take `news-archive`'s runs.
 * Shared behaviors and profiles are not the config's alone and are left.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { holdsArchive } from "./clean.ts";
import { readConfig } from "./config.ts";
import { crawlLookup, type RunningCrawl } from "./engine.ts";
import { dirSize, fileSize } from "./sizes.ts";
import { collectionFor, isSafeStoreName, type Store } from "./store.ts";

export interface RemoveItem {
  path: string;
  kind: "config" | "run" | "failed" | "archive" | "sidecar";
  bytes?: number;
  /** A run directory still holding an un-promoted WACZ. */
  holdsArchive?: boolean;
}

export type RemovePlan =
  | {
      ok: true;
      name: string;
      items: RemoveItem[];
      totalBytes: number;
      /** Behavior files the config references, left in place. */
      behaviors: string[];
      /** Archives in out/ named like the collection but with no sidecar, left in place. */
      unmatched: string[];
    }
  | { ok: false; reason: string };

export type Lookup = () => Promise<{ ok: boolean; crawls: RunningCrawl[] }>;

const SIDECAR = ".btrix.json";

const readdir = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function sizeOf(p: string): Promise<number | undefined> {
  try {
    return fs.statSync(p).isDirectory() ? await dirSize(p) : fileSize(p);
  } catch {
    return undefined;
  }
}

/** The config a sidecar names, or undefined for one that cannot be read. */
function sidecarConfig(file: string): string | undefined {
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof doc?.config === "string" ? doc.config : undefined;
  } catch {
    return undefined;
  }
}

export async function planRemove(store: Store, name: string, lookup: Lookup = crawlLookup): Promise<RemovePlan> {
  if (!isSafeStoreName(name)) return { ok: false, reason: `"${name}" is not a config name btrix could have made.` };

  // Deleting under a running container would break it, and "could not ask"
  // is not the same answer as "nothing is running".
  const { ok, crawls } = await lookup();
  if (!ok) return { ok: false, reason: "Could not ask the container engine what is running, so nothing was removed." };
  if (crawls.some((c) => c.config === name)) {
    return { ok: false, reason: `${name} is crawling right now. Stop it with btrix_stop first.` };
  }

  const items: RemoveItem[] = [];
  // Either extension, as configPath accepts. The fallback path only feeds
  // collectionFor, which reads nothing from a file that is not there.
  const configFile =
    [".yaml", ".yml"].map((ext) => path.join(store.configDir, `${name}${ext}`)).find((p) => fs.existsSync(p)) ??
    path.join(store.configDir, `${name}.yaml`);
  const hasConfig = fs.existsSync(configFile);
  if (hasConfig) items.push({ path: configFile, kind: "config" });

  const runName = new RegExp(`^${escapeRegExp(name)}-\\d{8}T\\d{6}$`);
  for (const [dir, kind] of [
    [store.runsDir, "run"],
    [store.failedDir, "failed"],
  ] as const) {
    for (const e of readdir(dir)) {
      if (!e.isDirectory() || !runName.test(e.name)) continue;
      const full = path.join(dir, e.name);
      items.push({ path: full, kind, ...(holdsArchive(full) ? { holdsArchive: true } : {}) });
    }
  }

  // An archive belongs to this config only when its sidecar says so: names in
  // out/ can be renamed by freeName, and need not match the config at all.
  // writeSidecar records the config as `<name>.yaml`, whatever its extension.
  const out = readdir(store.outDir);
  const sidecars = new Set(out.filter((e) => e.isFile() && e.name.endsWith(SIDECAR)).map((e) => e.name));
  for (const side of sidecars) {
    const sidePath = path.join(store.outDir, side);
    if (sidecarConfig(sidePath) !== `${name}.yaml`) continue;
    const base = side.slice(0, -SIDECAR.length);
    const wacz = path.join(store.outDir, `${base}.wacz`);
    const warcDir = path.join(store.outDir, base);
    if (fs.existsSync(wacz)) items.push({ path: wacz, kind: "archive" });
    else if (fs.existsSync(warcDir)) items.push({ path: warcDir, kind: "archive" });
    items.push({ path: sidePath, kind: "sidecar" });
  }

  const collection = collectionFor(configFile, name);
  const unmatched = out
    .filter((e) => !e.name.endsWith(SIDECAR))
    .filter((e) => !sidecars.has(`${e.name.replace(/\.wacz$/, "")}${SIDECAR}`))
    .filter((e) => {
      const base = e.name.replace(/\.wacz$/, "");
      return base === collection || base.startsWith(`${collection}-`);
    })
    .map((e) => path.join(store.outDir, e.name));

  if (!items.length) return { ok: false, reason: `Found nothing belonging to ${name}.` };

  for (const item of items) item.bytes = await sizeOf(item.path);
  return {
    ok: true,
    name,
    items,
    totalBytes: items.reduce((n, i) => n + (i.bytes ?? 0), 0),
    behaviors: hasConfig ? readConfig(configFile, name).behaviors : [],
    unmatched,
  };
}

/**
 * Delete the planned paths. Each is re-checked to sit directly inside one of
 * the store's config/, runs/, failed/ or out/ before removal, so a bug in
 * planning cannot turn this into a delete of something else.
 */
export async function applyRemove(
  store: Store,
  plan: Extract<RemovePlan, { ok: true }>,
): Promise<{ removed: string[]; refused: string[]; bytes: number }> {
  const roots = [store.configDir, store.runsDir, store.failedDir, store.outDir].map((r) => path.resolve(r));
  const removed: string[] = [];
  const refused: string[] = [];
  // Counted as we go, as applyClean does, so a refusal is not reported as freed.
  let bytes = 0;

  for (const item of plan.items) {
    const target = path.resolve(item.path);
    if (!roots.includes(path.dirname(target))) {
      refused.push(item.path);
      continue;
    }
    try {
      await fs.promises.rm(target, { recursive: true, force: true });
      removed.push(item.path);
      bytes += item.bytes ?? 0;
    } catch {
      refused.push(item.path);
    }
  }
  return { removed, refused, bytes };
}
