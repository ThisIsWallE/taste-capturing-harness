/**
 * Vercel entry: the whole web server as one serverless function (bundled to api/index.mjs by `npm run build:vercel`).
 * The deployment's files are read-only, so the data dir lives in /tmp: listings and photos are linked in from the
 * bundle, while sessions, profiles and messages are written there (per instance, gone on a cold start).
 * The benchmark ground truth is copied (not linked) so it can still be edited on the site.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const tmp = "/tmp/taste-data";
fs.mkdirSync(tmp, { recursive: true });
for (const f of ["images", "listings.json"]) {
  const dst = path.join(tmp, f);
  if (!fs.existsSync(dst)) fs.symlinkSync(path.join(root, "data", f), dst);
}
const gtSrc = path.join(root, "data", "benchmark");
const gtDst = path.join(tmp, "benchmark");
if (fs.existsSync(gtSrc) && !fs.existsSync(gtDst)) {
  fs.mkdirSync(gtDst, { recursive: true });
  for (const f of fs.readdirSync(gtSrc)) if (f.endsWith(".json")) fs.copyFileSync(path.join(gtSrc, f), path.join(gtDst, f));
} else if (!fs.existsSync(gtDst)) {
  // A git deploy has no personal ground truth: seed it from the snapshot stored with the newest benchmark run.
  const dir = path.join(root, "eval", "results");
  const latest = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("taste-benchmark-") && f.endsWith(".json")).sort().pop() : undefined;
  const snap: Record<string, unknown> = latest ? JSON.parse(fs.readFileSync(path.join(dir, latest), "utf8")).ground_truth ?? {} : {};
  fs.mkdirSync(gtDst, { recursive: true });
  for (const [set, g] of Object.entries(snap)) fs.writeFileSync(path.join(gtDst, set === "kommode" ? "ground-truth.json" : `ground-truth-${set}.json`), JSON.stringify(g));
}
process.env.TASTE_ROOT ??= root;
process.env.TASTE_DATA_DIR ??= tmp;
// Set TASTE_READONLY_LAB=1 in the Vercel project to stop visitors from editing the shipped ground truth.

const { createApp } = await import("./web/server.ts");
export default createApp();
