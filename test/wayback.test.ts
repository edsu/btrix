/**
 * Whether a replay page may send its URLs to the Wayback Machine. Everything
 * that cannot be shown to be safe -- a profile, or no record to check -- is a
 * refusal, because a page that is never given the lookup cannot leak.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { waybackGate } from "../src/wayback.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "btrix-wayback-"));
  fs.writeFileSync(path.join(dir, "x.wacz"), "");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const sidecar = (body: unknown) =>
  fs.writeFileSync(path.join(dir, "x.btrix.json"), typeof body === "string" ? body : JSON.stringify(body));

describe("waybackGate", () => {
  it("allows an archive whose config used no profile", () => {
    sidecar({ configText: "seeds:\n  - url: https://a.org/\n" });
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: true });
  });

  it("refuses an archive made with a login profile", () => {
    sidecar({ configText: "profile: /crawls/profiles/a.tar.gz\n" });
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: false, reason: "profile" });
  });

  it("refuses an indented profile key", () => {
    sidecar({ configText: "seeds:\n  - url: https://a.org/\n    profile: x\n" });
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: false, reason: "profile" });
  });

  it.each([
    ['"profile": x\n'],
    ["'profile': x\n"],
    ["profile : x\n"],
    ["{seeds: [{url: 'https://a.org/'}], profile: x}\n"],
    ["seeds:\n  - url: https://a.org/\nextra: /crawls/profiles/a.tar.gz\n"],
  ])("refuses other spellings of a profile: %j", (configText) => {
    sidecar({ configText });
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: false, reason: "profile" });
  });

  it("refuses when there is no sidecar", () => {
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: false, reason: "no-provenance" });
  });

  it("refuses when the sidecar has no configText", () => {
    sidecar({ config: "x.yaml" });
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: false, reason: "no-provenance" });
  });

  it("refuses when the sidecar is not JSON", () => {
    sidecar("{");
    expect(waybackGate(dir, "x.wacz")).toEqual({ allowed: false, reason: "no-provenance" });
  });
});
