/**
 * Benchmark lab glue: the latest benchmark results, scored against the best ground truth available.
 *
 * Scoring source, per set:
 *  1. the current ground truth on this machine, if it has a ranking (so refining it re-scores old runs);
 *  2. otherwise the ground-truth snapshot the run stored (newer runs carry one);
 *  3. otherwise the score the run recorded (older runs; nDCG@3 only).
 * That way the hosted demo, which has no personal ground truth, still shows the real results.
 */
import fs from "node:fs";
import path from "node:path";
import { getListing } from "../core/db.ts";
import { ROOT } from "../core/store.ts";
import { loadGT, ranking, scorePicks, type GroundTruth } from "./groundtruth.ts";

type Score = ReturnType<typeof scorePicks>;
export type ScoreSource = "current" | "snapshot" | "recorded";

/** Latest eval/results/taste-benchmark-*.json, with every shortlist scored. */
export function latestResults() {
  const dir = path.join(ROOT, "eval", "results");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("taste-benchmark-") && f.endsWith(".json")).sort() : [];
  if (!files.length) return { file: null, runs: [] };
  const file = files[files.length - 1];
  const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  const snapshots: Record<string, GroundTruth> = data.ground_truth ?? {};
  const card = (id: string) => {
    const l = getListing(id);
    return l ? { id, title: l.title, price: l.price_eur, image: l.images.find((i) => i.startsWith("/")) ?? null } : { id, title: "(unknown listing)", price: null, image: null };
  };
  const sources: Record<string, ScoreSource> = {};
  const score = (r: { set: string; picks: string[]; score?: Partial<Score> }): Score | Partial<Score> => {
    const current = loadGT(r.set);
    if (ranking(current).length) { sources[r.set] = "current"; return scorePicks(r.picks, current); }
    if (snapshots[r.set]) { sources[r.set] = "snapshot"; return scorePicks(r.picks, snapshots[r.set]); }
    sources[r.set] = "recorded";
    return { ndcg3: r.score?.ndcg3 ?? null };
  };
  const runs = data.runs.map((r: any) => {
    const set = r.set ?? "kommode";
    return { ...r, set, score: score({ ...r, set }), cards: r.picks.map(card) };
  });
  return { file, ...data, ground_truth: undefined, runs, score_sources: sources };
}
