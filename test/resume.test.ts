/**
 * Deciding from the crawler's own files whether a run can be resumed.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findResumable, interruptReason, resumePoint, stateHasWork } from "../src/resume.ts";
import { ensureStore, resolveStore, type Store } from "../src/store.ts";

let dir: string;
let store: Store;

const STATE_FILE = "collections/exp/crawls/20261217023801053-x-exp.yaml";

const item = (n: number) =>
  `    - '{"added":"2026-12-17T02:37:47.267Z","url":"http://host.docker.internal:8765/p${n}.html","seedId":0,"depth":5,"extraHops":0}'`;

function state(queued: number[], pending: number[]): string {
  const list = (key: string, ns: number[]) => (ns.length ? `  ${key}:\n${ns.map(item).join("\n")}\n` : `  ${key}: []\n`);
  return [
    "state:",
    "  id: 32353ba5d738-exp",
    "  extraSeeds: []",
    "  finished:",
    "    - http://host.docker.internal:8765/p1.html",
    list("queued", queued).trimEnd(),
    list("pending", pending).trimEnd(),
    "  sitemapDone: false",
    "  failed: []",
    "",
  ].join("\n");
}

function logLine(message: string): string {
  return JSON.stringify({ timestamp: "2026-12-17T02:38:00.000Z", logLevel: "info", context: "general", message, details: {} });
}
const interrupt = (n: number) => logLine(`Crawler interrupted: (reason: ${n}), gracefully finishing current pages`);

interface Opts {
  reason?: number;
  queued?: number[];
  pending?: number[];
  noState?: boolean;
  logLines?: string[];
}

function makeRun(root: string, opts: Opts = {}): string {
  const coll = path.join(root, "collections", "exp");
  fs.mkdirSync(path.join(coll, "logs"), { recursive: true });
  fs.mkdirSync(path.join(coll, "crawls"), { recursive: true });
  const lines = opts.logLines ?? [logLine("Browsertrix-Crawler 1.14.3 (with warcio.js 2.4.7)"), ...(opts.reason === undefined ? [] : [interrupt(opts.reason)])];
  fs.writeFileSync(path.join(coll, "logs", "20261217023650709.log"), lines.join("\n") + "\n");
  if (!opts.noState) fs.writeFileSync(path.join(root, STATE_FILE), state(opts.queued ?? [13], opts.pending ?? []));
  return root;
}

function newRun(name: string, opts: Opts = {}): string {
  return makeRun(path.join(dir, name), opts);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "btrix-resume-"));
  store = ensureStore(resolveStore({ cwd: dir, env: {} }));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("stateHasWork", () => {
  it("is true for queued items", () => expect(stateHasWork(state([13], []))).toBe(true));
  it("is true for pending items only", () => expect(stateHasWork(state([], [13]))).toBe(true));
  it("is false when both are empty", () => expect(stateHasWork(state([], []))).toBe(false));
  it("ignores finished items", () => expect(stateHasWork("state:\n  finished:\n    - a\n  queued: []\n  pending: []\n")).toBe(false));
});

describe("resumePoint", () => {
  it("returns the state file relative to the run", () => {
    const root = newRun("r", { reason: 6 });
    expect(resumePoint(root, "exp")).toEqual({ root, collection: "exp", stateFile: STATE_FILE });
  });

  it("is undefined when a newer log shows a run already resumed from this state", () => {
    const root = newRun("r", { reason: 6 });
    fs.writeFileSync(path.join(root, "collections/exp/logs/20261217023812932.log"), logLine("Browsertrix-Crawler 1.14.3") + "\n");
    expect(resumePoint(root, "exp")).toBeUndefined();
  });

  it("is undefined when the queue is empty", () => {
    expect(resumePoint(newRun("r", { reason: 6, queued: [], pending: [] }), "exp")).toBeUndefined();
  });

  it("is defined with only pending work", () => {
    expect(resumePoint(newRun("r", { reason: 6, queued: [], pending: [13] }), "exp")).toBeDefined();
  });

  it.each([1, 3])("is undefined for unresumable reason %i", (n) => {
    expect(resumePoint(newRun("r", { reason: n }), "exp")).toBeUndefined();
  });

  it.each([6, 2, 4, 8])("is defined for reason %i", (n) => {
    expect(resumePoint(newRun("r", { reason: n }), "exp")).toBeDefined();
  });

  it("is defined with no interrupt line, as after a saveState checkpoint", () => {
    expect(resumePoint(newRun("r"), "exp")).toBeDefined();
  });

  it("is undefined without a state file", () => {
    expect(resumePoint(newRun("r", { reason: 6, noState: true }), "exp")).toBeUndefined();
  });

  it("is undefined for a missing run", () => {
    expect(resumePoint(path.join(dir, "nope"), "exp")).toBeUndefined();
  });

  it("ignores old-style state file names", () => {
    const root = newRun("r", { reason: 6, noState: true });
    fs.writeFileSync(path.join(root, "collections/exp/crawls/crawl-20240620082411-37e0904562c3.yaml"), state([13], []));
    expect(resumePoint(root, "exp")).toBeUndefined();
  });

  it("picks the newest state file", () => {
    const root = newRun("r", { reason: 6 });
    const newer = "collections/exp/crawls/20261217023900000-x-exp.yaml";
    fs.writeFileSync(path.join(root, newer), state([14], []));
    expect(resumePoint(root, "exp")?.stateFile).toBe(newer);
  });
});

describe("interruptReason", () => {
  it("reads the newest log, last match winning", () => {
    const root = newRun("r", { logLines: [interrupt(6), interrupt(1)] });
    expect(interruptReason(root, "exp")).toBe(1);
  });

  it("looks only at the newest log", () => {
    const root = newRun("r", { reason: 1 });
    fs.writeFileSync(path.join(root, "collections/exp/logs/20261217023812932.log"), logLine("Browsertrix-Crawler 1.14.3") + "\n");
    expect(interruptReason(root, "exp")).toBeUndefined();
  });

  it("skips a partial first line in a long log", () => {
    const filler = logLine("x".repeat(1000));
    const lines = Array.from({ length: 400 }, () => filler);
    const root = newRun("r", { logLines: [interrupt(1), ...lines, interrupt(2)] });
    expect(interruptReason(root, "exp")).toBe(2);
  });

  // The interrupt line comes early in the stop, and the open pages and WACZ
  // packaging can log a great deal after it.
  it("finds an interrupt line far from the end of a long log", () => {
    const filler = logLine("x".repeat(1000));
    const lines = Array.from({ length: 1200 }, () => filler);
    const root = newRun("r", { logLines: [interrupt(1), ...lines] });
    expect(interruptReason(root, "exp")).toBe(1);
  });

  it("reads a line split across chunk boundaries", () => {
    // Lines of awkward lengths, so some cross every chunk boundary.
    const lines = Array.from({ length: 900 }, (_, i) => logLine("y".repeat(997 + (i % 7))));
    const root = newRun("r", { logLines: [...lines, interrupt(3), ...lines] });
    expect(interruptReason(root, "exp")).toBe(3);
  });

  it("is undefined with no logs", () => {
    expect(interruptReason(path.join(dir, "nope"), "exp")).toBeUndefined();
  });
});

describe("findResumable", () => {
  it("considers only the newest run", () => {
    makeRun(path.join(store.runsDir, "cfg-20261216T100000"), { reason: 6 });
    makeRun(path.join(store.runsDir, "cfg-20261217T100000"), { reason: 1 });
    expect(findResumable(store, "cfg", "exp")).toBeUndefined();
  });

  it("returns the newest run when it is resumable", () => {
    const root = path.join(store.runsDir, "cfg-20261217T100000");
    makeRun(root, { reason: 6 });
    expect(findResumable(store, "cfg", "exp")).toEqual({ root, collection: "exp", stateFile: STATE_FILE });
  });

  it("is undefined with no runs", () => {
    expect(findResumable(store, "cfg", "exp")).toBeUndefined();
  });

  // inventory, activeRun and the tailer all use the newest run that has the
  // collection, so an attempt that died before creating one must not hide
  // the stopped run from the offer.
  it("skips a newer run that never created the collection", () => {
    const root = path.join(store.runsDir, "cfg-20261216T100000");
    makeRun(root, { reason: 6 });
    fs.mkdirSync(path.join(store.runsDir, "cfg-20261217T100000"), { recursive: true });
    expect(findResumable(store, "cfg", "exp")?.root).toBe(root);
  });

  // The run's own config copy says which collection it wrote; the store's
  // config may have been edited since.
  it("reads the collection from the run's own copy of the config", () => {
    const root = path.join(store.runsDir, "cfg-20261217T100000");
    makeRun(root, { reason: 6 });
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.writeFileSync(path.join(root, "config", "cfg.yaml"), "collection: exp\n");
    expect(findResumable(store, "cfg", "renamed")).toEqual({ root, collection: "exp", stateFile: STATE_FILE });
  });

  it("falls back to the store's collection when the run has no config copy", () => {
    const root = path.join(store.runsDir, "cfg-20261217T100000");
    makeRun(root, { reason: 6 });
    expect(findResumable(store, "cfg", "exp")?.collection).toBe("exp");
  });
});
