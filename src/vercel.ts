/**
 * Vercel entry: the whole web server as one serverless function (bundled to api/index.mjs by `npm run build:vercel`).
 * The deployment's files are read-only, so the data dir lives in /tmp: listings and photos are linked in from the
 * bundle, while sessions, profiles and messages are written there (per instance, gone on a cold start).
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
process.env.TASTE_ROOT ??= root;
process.env.TASTE_DATA_DIR ??= tmp;
process.env.TASTE_READONLY_LAB ??= "1";

const { createApp } = await import("./web/server.ts");
export default createApp();
