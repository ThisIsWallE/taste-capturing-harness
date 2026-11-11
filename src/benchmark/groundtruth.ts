/**
 * Ground truth for the live benchmark: the user's own ranking of every listing in a category.
 *
 * 1. Swipe: love / like / dislike every listing. Once there is enough evidence, listings the taste model is
 *    confident the user would reject are auto-skipped (reviewable), so later swiping gets faster.
 * 2. Compare: liked listings are sorted with "which one is better?" pairs (binary insertion sort).
 *    Loves are sorted among loves and likes among likes, and loves rank above likes. That halves the comparisons.
 *
 * The result is one ordered list, best first; everything else counts as not relevant.
 * Stored in data/benchmark/ground-truth.json (gitignored: it is personal).
 */
import path from "node:path";
import { allListings, getListing } from "../core/db.ts";
import { DATA_DIR, readJson, writeJson } from "../core/store.ts";
import type { Listing, Signal } from "../core/types.ts";
import { TasteModel } from "../taste/model.ts";

export const GT_TASK = "Finde eine coole Kommode für mich, modern oder Holz, nicht zu teuer.";
export const GT_CATEGORY = "kommode";

type Bucket = "love" | "like";
interface Insertion { id: string; lo: number; hi: number }
export interface GroundTruth {
  category: string;
  task: string;
  swipes: Record<string, Exclude<Signal, "skip">>;
  auto_skipped: string[];
  order: Record<Bucket, string[]>; // sorted, best first
  inserting: Record<Bucket, Insertion | null>;
  comparisons: number;
  updated_at: string;
}

const FILE = () => path.join(DATA_DIR, "benchmark", "ground-truth.json");
const empty = (): GroundTruth => ({ category: GT_CATEGORY, task: GT_TASK, swipes: {}, auto_skipped: [], order: { love: [], like: [] }, inserting: { love: null, like: null }, comparisons: 0, updated_at: new Date().toISOString() });

export const loadGT = (): GroundTruth => ({ ...empty(), ...readJson<Partial<GroundTruth>>(FILE(), {}) }) as GroundTruth;
const save = (g: GroundTruth) => writeJson(FILE(), { ...g, updated_at: new Date().toISOString() });

/** Everything the user should judge: transcribed real listings of the category. */
export const pool = (g = loadGT()): Listing[] => allListings().filter((l) => l.category === g.category && l.transcription);

function model(g: GroundTruth) {
  const feedback = Object.entries(g.swipes).map(([listing_id, signal]) => ({ listing_id, signal, at: "" }));
  return new TasteModel({ feedback, explicit: {}, prior: {}, lookup: getListing });
}

/**
 * Auto-skip: after at least 12 swipes with 3+ dislikes, skip listings that score clearly below every liked one.
 * The margin shrinks as evidence grows, so the more you swipe, the more gets skipped.
 */
function autoSkip(g: GroundTruth) {
  const n = Object.keys(g.swipes).length;
  const liked = Object.entries(g.swipes).filter(([, s]) => s !== "dislike").map(([id]) => id);
  const disliked = n - liked.length;
  if (n < 12 || disliked < 3 || !liked.length) return;
  const m = model(g);
  const likedScores = liked.map((id) => m.score(getListing(id)!)).sort((a, b) => a - b);
  const floor = likedScores[Math.floor(likedScores.length * 0.1)]; // ignore the single weirdest like
  const margin = Math.max(0.15, 0.6 - 0.012 * n);
  for (const l of pool(g)) {
    if (g.swipes[l.id] || g.auto_skipped.includes(l.id)) continue;
    if (m.score(l) < floor - margin) g.auto_skipped.push(l.id);
  }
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

export function state() {
  const g = loadGT();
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
    task: g.task, category: g.category, phase,
    progress: { total: p.length, swiped, liked, auto_skipped: g.auto_skipped.length, remaining: p.length - swiped - g.auto_skipped.length, comparisons: g.comparisons, comparisons_left_est: left },
    card: card ? card.id : null,
    pair: pair ? { a: pair[0], b: pair[1], bucket: pair[2] } : null,
    ranking: ranking(g),
    auto_skipped: g.auto_skipped,
  };
}

export function swipe(id: string, signal: Exclude<Signal, "skip">) {
  const g = loadGT();
  if (!getListing(id)) throw new Error(`No listing ${id}`);
  g.swipes[id] = signal;
  g.auto_skipped = g.auto_skipped.filter((x) => x !== id);
  autoSkip(g);
  save(g);
}

export function compare(winner: string, loser: string) {
  const g = loadGT();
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
export function restore(id: string) {
  const g = loadGT();
  g.auto_skipped = g.auto_skipped.filter((x) => x !== id);
  save(g);
}

export function reset() { save(empty()); }

/** The final order, best first: sorted loves, then sorted likes. Unsorted members are appended at the end of their bucket. */
export function ranking(g = loadGT()): string[] {
  const out: string[] = [];
  for (const b of ["love", "like"] as Bucket[]) {
    const members = Object.entries(g.swipes).filter(([, s]) => s === b).map(([id]) => id);
    out.push(...g.order[b].filter((id) => members.includes(id)), ...members.filter((id) => !g.order[b].includes(id)));
  }
  return out;
}

/**
 * Score a shortlist against the ground truth.
 *  - gain of the listing at rank r (0-based) among N ranked listings: (N - r) / N; anything not liked: 0
 *  - nDCG@3 against the ideal shortlist (the user's own top 3)
 */
export function scorePicks(ids: string[], g = loadGT()) {
  const R = ranking(g);
  const N = R.length;
  const gain = (id: string) => { const r = R.indexOf(id); return r < 0 ? 0 : (N - r) / N; };
  const dcg = (xs: number[]) => xs.reduce((a, x, i) => a + x / Math.log2(i + 2), 0);
  const picks = ids.slice(0, 3);
  const ideal = dcg(R.slice(0, 3).map(gain));
  return {
    ndcg3: ideal ? +(dcg(picks.map(gain)) / ideal).toFixed(3) : null,
    in_top10: picks.filter((id) => { const r = R.indexOf(id); return r >= 0 && r < 10; }).length,
    best_rank: picks.map((id) => R.indexOf(id)).filter((r) => r >= 0).sort((a, b) => a - b)[0] ?? null,
    picks: picks.map((id) => ({ id, rank: R.indexOf(id) >= 0 ? R.indexOf(id) + 1 : null, verdict: g.swipes[id] ?? (g.auto_skipped.includes(id) ? "auto-skipped" : "unrated") })),
    ranked: N,
  };
}
