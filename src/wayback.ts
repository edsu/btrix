/**
 * Whether a replay page may look its URLs up in the Wayback Machine.
 *
 * The lookup runs in the browser, from the page serve.ts generates, and sends
 * each viewed URL to archive.org. That is fine for a public site and not for a
 * logged-in crawl, whose URLs can carry account names or tokens. So the
 * decision is made here, on the server, when the page is generated: a page
 * that is never given the lookup script cannot send anything, whatever its
 * toggle says.
 *
 * Default deny. The sidecar's recorded config is the only evidence of how an
 * archive was made; without it there is no telling, so there is no lookup.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type WaybackGate = { allowed: true } | { allowed: false; reason: "profile" | "no-provenance" };

/** Whether the replay page for `source` (a .wacz in `dir`) may look pages up in the Wayback Machine. */
export function waybackGate(dir: string, source: string): WaybackGate {
  // The same naming writeSidecar uses.
  const sidecar = path.join(dir, `${source.replace(/\.wacz$/, "")}.btrix.json`);
  let configText: unknown;
  try {
    configText = JSON.parse(fs.readFileSync(sidecar, "utf8"))?.configText;
  } catch {
    return { allowed: false, reason: "no-provenance" };
  }
  if (typeof configText !== "string") return { allowed: false, reason: "no-provenance" };
  // Read without a YAML parser, so it fails closed: a `profile` key in any
  // spelling the crawler's loader accepts -- indented, quoted, spaced before
  // the colon, inside a flow mapping -- or anything pointing into profiles/.
  // A false refusal costs a lookup; a false allow sends a logged-in crawl's URLs out.
  if (/["']?\bprofile["']?\s*:/.test(configText) || configText.includes("/profiles/")) {
    return { allowed: false, reason: "profile" };
  }
  return { allowed: true };
}
