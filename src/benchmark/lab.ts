/**
 * Benchmark lab glue: the latest benchmark results, re-scored against the current ground truth.
 */
import fs from "node:fs";
import path from "node:path";
import { getListing } from "../core/db.ts";
import { ROOT } from "../core/store.ts";
import { scorePicks } from "./groundtruth.ts";

/** Latest eval/results/taste-benchmark-*.json, with every shortlist scored against today's ground truth. */
export function latestResults() {
  const dir = path.join(ROOT, "eval", "results");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("taste-benchmark-") && f.endsWith(".json")).sort() : [];
  if (!files.length) return { file: null, runs: [] };
  const data = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8"));
  const card = (id: string) => { const l = getListing(id); return l ? { id, title: l.title, price: l.price_eur, image: l.images.find((i) => i.startsWith("/")) ?? null } : { id, title: "(unknown listing)", price: null, image: null }; };
  return { file: files[files.length - 1], ...data, runs: data.runs.map((r: any) => ({ ...r, set: r.set ?? "kommode", score: scorePicks(r.picks, r.set ?? "kommode"), cards: r.picks.map(card) })) };
}
