/**
 * The taste model: an interpretable, evidence-counting preference model over photo-derived features.
 *
 * Why not embeddings / a neural ranker? With 5–30 swipes there is far too little data to fit anything big.
 * A per-feature evidence model (a smoothed naive-Bayes-style log-odds proxy) learns in a handful of swipes,
 * every number is explainable ("you liked 4/5 pieces with tapered legs"), and the same weights can be
 * written to taste.md and read back by any agent. Visual embeddings can be added as one more feature group.
 *
 * Signals:
 *   love  (+2)  — "this is it", goes to the moodboard
 *   like  (+1)
 *   dislike(-1) — blame is diluted across features unless the user names reasons (critique)
 *   reasons     — explicit critique on one attribute ("not this color") = strong, targeted evidence
 *   explicit    — prefer/avoid from natural language, set by the agent (e.g. "I want light wood")
 */
import type { FeedbackEvent, Listing } from "../core/types.ts";
import { features, jaccard, label, type Features } from "./features.ts";

export interface Evidence {
  pos: number;
  neg: number;
}

export interface ModelInput {
  feedback: FeedbackEvent[];
  explicit: Record<string, number>; // +1 prefer, -1 avoid (can be fractional)
  prior: Record<string, number>; // long-term profile weights in [-1, 1]
  lookup: (id: string) => Listing | undefined;
}

const PRIOR_STRENGTH = 1.5; // long-term taste counts like ~1.5 swipes per feature
const SMOOTH = 1.0;
const EXPLICIT_WEIGHT = 1.2;
const DISLIKE_BLAME = 0.6; // without reasons, a dislike only partly blames each feature
const REASON_BLAME = 2.5; // naming a reason is strong evidence
const SIGNAL: Record<string, number> = { love: 2, like: 1, dislike: -1, skip: 0 };

export class TasteModel {
  evidence: Record<string, Evidence> = {};
  constructor(private input: ModelInput) {
    for (const ev of input.feedback) {
      const l = input.lookup(ev.listing_id);
      if (!l) continue;
      const s = SIGNAL[ev.signal] ?? 0;
      if (!s && !ev.reasons?.length) continue;
      const f = features(l);
      const reasons = new Set(ev.reasons ?? []);
      for (const [k, x] of Object.entries(f)) {
        const e = (this.evidence[k] ??= { pos: 0, neg: 0 });
        if (s > 0) e.pos += s * x;
        else if (s < 0) e.neg += x * (reasons.size ? (reasons.has(k) ? REASON_BLAME : 0.15) : DISLIKE_BLAME);
      }
      // reasons can also name features not on the item (e.g. "too dark" -> color=dark-wood)
      for (const k of reasons) if (!(k in f)) (this.evidence[k] ??= { pos: 0, neg: 0 }).neg += s >= 0 ? 0 : REASON_BLAME;
    }
  }

  /** Learned weight for one feature in roughly [-1.5, 1.5]. */
  weight(k: string): number {
    const e = this.evidence[k] ?? { pos: 0, neg: 0 };
    const prior = this.input.prior[k] ?? 0;
    const w = (e.pos - e.neg + PRIOR_STRENGTH * prior) / (e.pos + e.neg + PRIOR_STRENGTH + SMOOTH);
    return w + EXPLICIT_WEIGHT * (this.input.explicit[k] ?? 0);
  }

  /** 0..1: how unsure we are about this feature (1 = never seen). */
  uncertainty(k: string): number {
    const e = this.evidence[k];
    const n = (e ? e.pos + e.neg : 0) + (this.input.prior[k] ? PRIOR_STRENGTH : 0);
    return 1 / Math.sqrt(1 + n);
  }

  score(l: Listing): number {
    const f = features(l);
    let s = 0, norm = 0;
    for (const [k, x] of Object.entries(f)) {
      s += x * this.weight(k);
      norm += x;
    }
    return norm ? s / Math.sqrt(norm) : 0;
  }

  itemUncertainty(l: Listing): number {
    const f = features(l);
    const ks = Object.keys(f);
    return ks.reduce((a, k) => a + this.uncertainty(k) * f[k], 0) / (ks.reduce((a, k) => a + f[k], 0) || 1);
  }

  /** Top contributing features for an item — the "why" behind a recommendation. */
  explain(l: Listing, n = 3) {
    const contrib = Object.entries(features(l))
      .map(([k, x]) => ({ key: k, label: label(k), contribution: +(x * this.weight(k)).toFixed(3) }))
      .sort((a, b) => b.contribution - a.contribution);
    return {
      because: contrib.filter((c) => c.contribution > 0.05).slice(0, n),
      despite: contrib.filter((c) => c.contribution < -0.05).slice(-2).reverse(),
    };
  }

  /** Strongest learned preferences, for the moodboard bubbles and taste.md. */
  topFeatures(n = 8) {
    const keys = new Set([...Object.keys(this.evidence), ...Object.keys(this.input.explicit), ...Object.keys(this.input.prior)]);
    const all = [...keys].map((k) => ({ key: k, label: label(k), weight: +this.weight(k).toFixed(3), evidence: this.evidence[k] ?? { pos: 0, neg: 0 } }));
    return {
      likes: all.filter((a) => a.weight > 0.15).sort((a, b) => b.weight - a.weight).slice(0, n),
      dislikes: all.filter((a) => a.weight < -0.15).sort((a, b) => a.weight - b.weight).slice(0, n),
    };
  }
}

/**
 * Picks the next cards to show. Active learning: early on we explore (diverse, uncertain items),
 * later we exploit (likely matches) — but always keep the batch visually diverse (MMR), and
 * always include one "wildcard" so the user can discover they like something unexpected.
 */
export function selectBatch(model: TasteModel, pool: Listing[], n: number, nFeedback: number): Listing[] {
  if (!pool.length) return [];
  const beta = nFeedback === 0 ? 3 : Math.max(0.25, 1.4 / Math.sqrt(1 + nFeedback / 4)); // exploration weight
  const lambda = nFeedback === 0 ? 1.2 : 0.5; // diversity weight
  const feats = new Map(pool.map((l) => [l.id, features(l)] as [string, Features]));
  const quality = (l: Listing) => (l.transcription?.photo_quality === "poor" ? -0.15 : 0);
  const acq = new Map(pool.map((l) => [l.id, model.score(l) + beta * model.itemUncertainty(l) + quality(l)]));
  const picked: Listing[] = [];
  const rest = [...pool];
  const nMain = nFeedback === 0 ? n : n - 1;
  while (picked.length < nMain && rest.length) {
    let best = 0, bestVal = -Infinity;
    for (let i = 0; i < rest.length; i++) {
      const f = feats.get(rest[i].id)!;
      const sim = picked.length ? Math.max(...picked.map((p) => jaccard(f, feats.get(p.id)!))) : 0;
      const v = acq.get(rest[i].id)! - lambda * sim;
      if (v > bestVal) (bestVal = v), (best = i);
    }
    picked.push(rest.splice(best, 1)[0]);
  }
  if (picked.length < n && rest.length) {
    // wildcard: most uncertain remaining item
    rest.sort((a, b) => model.itemUncertainty(b) - model.itemUncertainty(a));
    picked.push(rest[0]);
  }
  return picked;
}

/** Final ranking with MMR so the top 3 are good AND not three copies of the same thing. */
export function rankTop(model: TasteModel, pool: Listing[], k: number, boost: Record<string, number> = {}, lambda = 0.35): Listing[] {
  const feats = new Map(pool.map((l) => [l.id, features(l)] as [string, Features]));
  const base = new Map(pool.map((l) => [l.id, model.score(l) + (boost[l.id] ?? 0)]));
  const rest = [...pool].sort((a, b) => base.get(b.id)! - base.get(a.id)!).slice(0, 60);
  const out: Listing[] = [];
  while (out.length < k && rest.length) {
    let best = 0, bestVal = -Infinity;
    for (let i = 0; i < rest.length; i++) {
      const sim = out.length ? Math.max(...out.map((p) => jaccard(feats.get(rest[i].id)!, feats.get(p.id)!))) : 0;
      const v = base.get(rest[i].id)! - lambda * sim;
      if (v > bestVal) (bestVal = v), (best = i);
    }
    out.push(rest.splice(best, 1)[0]);
  }
  return out;
}
