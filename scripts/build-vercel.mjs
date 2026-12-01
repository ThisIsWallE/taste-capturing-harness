/**
 * Builds the hosted demo in Vercel's Build Output API format (.vercel/output), so Vercel can build it from a plain
 * git checkout: every push to main deploys, and `vercel deploy` works the same way from a local checkout.
 *
 *   .vercel/output/config.json                       every path → the one function
 *   .vercel/output/functions/index.func/index.mjs    the whole web server, bundled with esbuild
 *   .vercel/output/functions/index.func/{data,web,ui,eval/results}   files the server reads at run time
 *
 * data/benchmark/ (the personal ground truth, gitignored) is included only when it exists, i.e. when deploying from a
 * checkout that has it. Without it, /benchmark shows the results scored against the snapshot stored with each run.
 */
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".vercel", "output");
const fn = path.join(out, "functions", "index.func");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(fn, { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "vercel.ts")],
  outfile: path.join(fn, "index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
});

const copy = (rel) => {
  const src = path.join(root, rel);
  if (!fs.existsSync(src)) return false;
  fs.cpSync(src, path.join(fn, rel), { recursive: true, filter: (f) => !f.endsWith(".tmp") && !f.includes(`${path.sep}live`) });
  return true;
};
for (const rel of ["data/images", "data/listings.json", "web", "ui", "eval/results"]) if (!copy(rel)) throw new Error(`missing ${rel}`);
const gt = copy("data/benchmark");

fs.writeFileSync(path.join(fn, ".vc-config.json"), JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 60 }, null, 2));
fs.writeFileSync(path.join(out, "config.json"), JSON.stringify({ version: 3, routes: [{ src: "/(.*)", dest: "/index" }] }, null, 2));
console.log(`built .vercel/output (ground truth ${gt ? "included" : "not present: results use their stored snapshot"})`);
