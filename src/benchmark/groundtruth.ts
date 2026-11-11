/**
 * Ground truth for the live benchmark: the user's own ranking of every listing in a benchmark set
 * (one task over one or more categories, e.g. "Tisch" = Couchtisch + Beistelltisch).
 *
 * 1. Swipe: love / like / dislike every listing. Once there is enough evidence, listings the taste model is
 *    confident the user would reject are auto-skipped (reviewable), so later swiping gets faster.
 * 2. Compare: liked listings are sorted with "which one is better?" pairs (binary insertion sort).
 *    Loves are sorted among loves and likes among likes, and loves rank above likes. That halves the comparisons.
 *
 * The result is one ordered list, best first; everything else counts as not relevant.
 *
 * Price: the user rates the look only. Each set's task names an explicit budget ("nicht zu teuer (bis 200 €)"),
 * about the 70th percentile of the set's prices, and scoring applies the same budget: the ideal shortlist is the
 * user's best listings within budget, and a pick over budget (or without a stated price) scores 0.
 * Stored per set in data/benchmark/ground-truth[-<set>].json (gitignored: it is personal).
 */
import path from "node:path";
import { allListings, getListing } from "../core/db.ts";
import { DATA_DIR, readJson, writeJson } from "../core/store.ts";
import type { Listing, Signal } from "../core/types.ts";
import { TasteModel } from "../taste/model.ts";

export interface BenchSet {
  key: string;
  label: string;
  categories: string[];
  task: string;
  /** "Nicht zu teuer" as a number: the task states it, and scoring only counts listings with a price at or below it. */
  budget: number;
  /** What the taste board searches for in this set (query + main category for start_taste_session). */
  board: { query: string; category: string };
}
export const BENCH_SETS: BenchSet[] = [
  { key: "kommode", label: "Kommode", categories: ["kommode"], budget: 200, task: "Finde eine coole Kommode für mich, modern oder Holz, nicht zu teuer (bis 200 €).", board: { query: "Kommode", category: "kommode" } },
  { key: "lampe", label: "Lampe", categories: ["lampe"], budget: 50, task: "Finde eine schöne Lampe für mich, nicht zu teuer (bis 50 €).", board: { query: "Lampe", category: "lampe" } },
  { key: "tisch", label: "Couch- & Beistelltisch", categories: ["couchtisch", "beistelltisch"], budget: 100, task: "Finde einen coolen Couch- oder Beistelltisch für mich, nicht zu teuer (bis 100 €).", board: { query: "Couchtisch Beistelltisch", category: "couchtisch" } },
  { key: "teppich", label: "Teppich", categories: ["teppich"], budget: 100, task: "Finde einen schönen Teppich für mich, nicht zu teuer (bis 100 €).", board: { query: "Teppich", category: "teppich" } },
];
export const benchSet = (key = "kommode"): BenchSet => {
  const b = BENCH_SETS.find((x) => x.key === key);
  if (!b) throw new Error(`Unknown benchmark set "${key}" (${BENCH_SETS.map((x) => x.key).join(", ")})`);
  return b;
};
/** A listing fits the set's budget if it states a price at or below it (free counts; "VB" without a price doesn't). */
export const withinBudget = (id: string, set: string) => { const p = getListing(id)?.price_eur; return p != null && p <= benchSet(set).budget; };
/** Kept for the Kommode task text used elsewhere. */
export const GT_TASK = BENCH_SETS[0].task;

type Bucket = "love" | "like";
export type SkipMode = "off" | "careful" | "fast";
const SKIP: Record<Exclude<SkipMode, "off">, { minRatedShare: number; minRated: number; minDislikes: number; margin: (n: number) => number; floorQuantile: number; maxShare: number }> = {
  // careful: rate at least 40% of the set first, skip only clearly worse than the least-liked favourite, never more than a quarter of the set
  careful: { minRatedShare: 0.4, minRated: 20, minDislikes: 5, margin: (n) => Math.max(0.35, 0.9 - 0.01 * n), floorQuantile: 0, maxShare: 0.25 },
  // fast: the original behaviour (starts after 12 ratings, no cap)
  fast: { minRatedShare: 0, minRated: 12, minDislikes: 3, margin: (n) => Math.max(0.15, 0.6 - 0.012 * n), floorQuantile: 0.1, maxShare: 1 },
};
interface Insertion { id: string; lo: number; hi: number }
export interface GroundTruth {
  set: string;
  task: string;
  swipes: Record<string, Exclude<Signal, "skip">>;
  auto_skipped: string[];
  /** How eagerly listings get skipped: off (rate everything), careful (default) or fast. */
  skip_mode?: SkipMode;
  /** Listings the user brought back from auto-skip; never skipped again. */
  keep?: string[];
  order: Record<Bucket, string[]>; // sorted, best first
  inserting: Record<Bucket, Insertion | null>;
  comparisons: number;
  updated_at: string;
}

// The Kommode set keeps its original file name, so an existing ground truth stays valid.
const FILE = (set: string) => path.join(DATA_DIR, "benchmark", set === "kommode" ? "ground-truth.json" : `ground-truth-${set}.json`);
const empty = (set: string): GroundTruth => ({ set, task: benchSet(set).task, swipes: {}, auto_skipped: [], order: { love: [], like: [] }, inserting: { love: null, like: null }, comparisons: 0, updated_at: new Date().toISOString() });

export const loadGT = (set = "kommode"): GroundTruth => {
  const { category: _legacy, ...stored } = readJson<Partial<GroundTruth> & { category?: string }>(FILE(set), {});
  return { ...empty(set), ...stored, set, task: benchSet(set).task } as GroundTruth;
};
const save = (g: GroundTruth) => writeJson(FILE(g.set), { ...g, updated_at: new Date().toISOString() });

/** Everything the user should judge: transcribed real listings of the set's categories. */
export const pool = (g: GroundTruth): Listing[] => { const cats = benchSet(g.set).categories; return allListings().filter((l) => cats.includes(l.category) && l.transcription); };

function model(g: GroundTruth) {
  const feedback = Object.entries(g.swipes).map(([listing_id, signal]) => ({ listing_id, signal, at: "" }));
  return new TasteModel({ feedback, explicit: {}, prior: {}, lookup: getListing });
}

/**
 * Auto-skip: once there is enough evidence, skip listings that score clearly below every liked one.
 * The margin shrinks as evidence grows, so the more you rate, the more can be skipped. "careful" (default) starts
 * late and caps the skipped share; "off" never skips. Skipped listings stay reviewable.
 */
function autoSkip(g: GroundTruth) {
  const mode = g.skip_mode ?? "careful";
  if (mode === "off") return;
  const cfg = SKIP[mode];
  const total = pool(g).length;
  const n = Object.keys(g.swipes).length;
  const liked = Object.entries(g.swipes).filter(([, s]) => s !== "dislike").map(([id]) => id);
  if (n < Math.max(cfg.minRated, Math.ceil(total * cfg.minRatedShare)) || n - liked.length < cfg.minDislikes || !liked.length) return;
  const m = model(g);
  const likedScores = liked.map((id) => m.score(getListing(id)!)).sort((a, b) => a - b);
  const floor = likedScores[Math.floor(likedScores.length * cfg.floorQuantile)];
  const margin = cfg.margin(n);
  const room = Math.floor(total * cfg.maxShare) - g.auto_skipped.length;
  if (room <= 0) return;
  const candidates = pool(g)
    .filter((l) => !g.swipes[l.id] && !g.auto_skipped.includes(l.id) && !(g.keep ?? []).includes(l.id))
    .map((l) => ({ id: l.id, score: m.score(l) }))
    .filter((x) => x.score < floor - margin)
    .sort((a, b) => a.score - b.score) // the clearest rejects first
    .slice(0, room);
  g.auto_skipped.push(...candidates.map((x) => x.id));
}

/** Change how eagerly listings get skipped. "off" also puts every skipped listing back into the queue. */
export function setSkipMode(set: string, mode: SkipMode) {
  const g = loadGT(set);
  g.skip_mode = mode;
  if (mode === "off") g.auto_skipped = [];
  save(g);
}

/**
 * "Rate more": bring back the n skipped listings the model is least sure about (highest score, i.e. closest to
 * the favourites), so each batch is the most informative one. They are never auto-skipped again.
 */
export function rateMore(set: string, n = 10) {
  const g = loadGT(set);
  const m = model(g);
  const back = g.auto_skipped.map((id) => ({ id, score: m.score(getListing(id)!) })).sort((a, b) => b.score - a.score).slice(0, n).map((x) => x.id);
  g.auto_skipped = g.auto_skipped.filter((id) => !back.includes(id));
  g.keep = [...new Set([...(g.keep ?? []), ...back])];
  save(g);
  return { restored: back.length, still_skipped: g.auto_skipped.length };
}

/** Next card to swipe: the one the model is least sure about (most informative), ties broken by price. */
function nextCard(g: GroundTruth): Listing | null {
  const rest = pool(g).filter((l) => !g.swipes[l.id] && !g.auto_skipped.includes(l.id));
  if (!rest.length) return null;
  const m = model(g);
  return rest.sort((a, b) => m.itemUncertainty(b) - m.itemUncertainty(a) || (a.price_eur ?? 0) - (b.price_eur ?? 0))[0];
}

/** Advance the insertion sort until it needs a human comparison. Returns the pair to show, or null when sorted. */
function nextPair(g: GroundTruth): [string, string, Bucket] | null {
  for (const b of ["love", "like"] as Bucket[]) {
    const members = Object.entries(g.swipes).filter(([, s]) => s === b).map(([id]) => id);
    const order = g.order[b].filter((id) => g.swipes[id] === b);
    g.order[b] = order;
    if (g.inserting[b] && g.swipes[g.inserting[b]!.id] !== b) g.inserting[b] = null;
    for (;;) {
      if (!g.inserting[b]) {
        const next = members.find((id) => !order.includes(id));
        if (!next) break;
        if (!order.length) { order.push(next); continue; }
        g.inserting[b] = { id: next, lo: 0, hi: order.length };
      }
      const ins = g.inserting[b]!;
      if (ins.lo >= ins.hi) { order.splice(ins.lo, 0, ins.id); g.inserting[b] = null; continue; }
      const mid = Math.floor((ins.lo + ins.hi) / 2);
      return [ins.id, order[mid], b];
    }
  }
  return null;
}

export function state(set = "kommode") {
  const g = loadGT(set);
  const p = pool(g);
  const card = nextCard(g);
  const pair = card ? null : nextPair(g);
  save(g);
  const swiped = Object.keys(g.swipes).length;
  const liked = Object.values(g.swipes).filter((s) => s !== "dislike").length;
  const phase = card ? "swipe" : pair ? "compare" : "done";
  // Rough remaining comparisons: about log2(size) per listing still to insert.
  const left = (["love", "like"] as Bucket[]).reduce((a, b) => {
    const total = Object.values(g.swipes).filter((s) => s === b).length;
    const placed = g.order[b].length;
    return a + Math.max(0, total - placed) * Math.max(1, Math.ceil(Math.log2(Math.max(2, placed + 1))));
  }, 0);
  return {
    set: g.set, label: benchSet(g.set).label, task: g.task, budget: benchSet(g.set).budget, skip_mode: g.skip_mode ?? "careful", phase,
    progress: { total: p.length, swiped, liked, auto_skipped: g.auto_skipped.length, remaining: p.length - swiped - g.auto_skipped.length, comparisons: g.comparisons, comparisons_left_est: left },
    card: card ? card.id : null,
    pair: pair ? { a: pair[0], b: pair[1], bucket: pair[2] } : null,
    ranking: ranking(g),
    in_budget: ranking(g).filter((id) => withinBudget(id, g.set)),
    auto_skipped: g.auto_skipped,
  };
}

export function swipe(set: string, id: string, signal: Exclude<Signal, "skip">) {
  const g = loadGT(set);
  if (!getListing(id)) throw new Error(`No listing ${id}`);
  g.swipes[id] = signal;
  g.auto_skipped = g.auto_skipped.filter((x) => x !== id);
  autoSkip(g);
  save(g);
}

export function compare(set: string, winner: string, loser: string) {
  const g = loadGT(set);
  for (const b of ["love", "like"] as Bucket[]) {
    const ins = g.inserting[b];
    if (!ins) continue;
    const mid = Math.floor((ins.lo + ins.hi) / 2);
    if (ins.id === winner && g.order[b][mid] === loser) ins.hi = mid; // new one is better: search the upper half
    else if (ins.id === loser && g.order[b][mid] === winner) ins.lo = mid + 1;
    else continue;
    g.comparisons++;
    save(g);
    return;
  }
  throw new Error("That pair is not the one being compared right now");
}

/** Put an auto-skipped listing back into the swipe queue. */
export function restore(set: string, id: string) {
  const g = loadGT(set);
  g.auto_skipped = g.auto_skipped.filter((x) => x !== id);
  g.keep = [...new Set([...(g.keep ?? []), id])];
  save(g);
}

export function reset(set = "kommode") { save(empty(set)); }

/** Progress of every set, for the set picker. */
export function overview() {
  return BENCH_SETS.map((b) => {
    const g = loadGT(b.key);
    const total = pool(g).length, swiped = Object.keys(g.swipes).length;
    return { key: b.key, label: b.label, task: b.task, budget: b.budget, total, swiped, auto_skipped: g.auto_skipped.length, ranked: ranking(g).length, done: total > 0 && swiped + g.auto_skipped.length >= total && !nextPairPeek(g) };
  });
}
function nextPairPeek(g: GroundTruth) { const copy = JSON.parse(JSON.stringify(g)) as GroundTruth; return nextPair(copy); }

/** The final order, best first: sorted loves, then sorted likes. Unsorted members are appended at the end of their bucket. */
export function ranking(g: GroundTruth = loadGT()): string[] {
  const out: string[] = [];
  for (const b of ["love", "like"] as Bucket[]) {
    const members = Object.entries(g.swipes).filter(([, s]) => s === b).map(([id]) => id);
    out.push(...g.order[b].filter((id) => members.includes(id)), ...members.filter((id) => !g.order[b].includes(id)));
  }
  return out;
}

/**
 * Score a shortlist against the ground truth, under the set's budget.
 *  - R = the user's order restricted to listings within budget (the user rated the look; the task set the price)
 *  - gain of the listing at rank r (0-based) in R: (N - r) / N; anything else (not liked, over budget, no price): 0
 *  - nDCG@3 against the ideal shortlist: the user's own top 3 within budget
 */
export function scorePicks(ids: string[], set: string | GroundTruth = "kommode") {
  const g = typeof set === "string" ? loadGT(set) : set;
  const R = ranking(g).filter((id) => withinBudget(id, g.set));
  const N = R.length;
  const gain = (id: string) => { const r = R.indexOf(id); return r < 0 ? 0 : (N - r) / N; };
  const dcg = (xs: number[]) => xs.reduce((a, x, i) => a + x / Math.log2(i + 2), 0);
  const picks = ids.slice(0, 3);
  const ideal = dcg(R.slice(0, 3).map(gain));
  const verdict = (id: string) => (!withinBudget(id, g.set) ? "over budget" : g.swipes[id] ?? (g.auto_skipped.includes(id) ? "auto-skipped" : "unrated"));
  return {
    ndcg3: ideal ? +(dcg(picks.map(gain)) / ideal).toFixed(3) : null,
    in_top10: picks.filter((id) => { const r = R.indexOf(id); return r >= 0 && r < 10; }).length,
    best_rank: picks.map((id) => R.indexOf(id)).filter((r) => r >= 0).sort((a, b) => a - b)[0] ?? null,
    picks: picks.map((id) => ({ id, rank: R.indexOf(id) >= 0 ? R.indexOf(id) + 1 : null, verdict: verdict(id) })),
    ranked: N,
    budget: benchSet(g.set).budget,
  };
}
