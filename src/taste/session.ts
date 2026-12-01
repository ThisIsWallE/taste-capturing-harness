/** A taste session = one shopping intent ("a Kommode for my hallway") + the swipes collected for it. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getListing, query } from "../core/db.ts";
import { DATA_DIR, SESSION_DIR, readJson, writeJson } from "../core/store.ts";
import type { Constraints, FeedbackEvent, Listing } from "../core/types.ts";
import { features, label } from "./features.ts";
import { TasteModel, rankTop, selectBatch } from "./model.ts";
import { describe, loadProfile, priorFor } from "./profile.ts";

export interface Session {
  id: string;
  created_at: string;
  query: string;
  category: string;
  constraints: Constraints;
  explicit: Record<string, number>;
  feedback: FeedbackEvent[];
  batches: string[][];
  top_history: string[][];
  committed: boolean;
  /** Listings the user picked with "Select" in the board (results loop, top 3, single listing). */
  selected?: string[];
  /** Ignore the long-term taste profile everywhere in this session (benchmark taste step). */
  no_profile?: boolean;
}

// Session ids become file names, so only the format createSession makes ("ts_" + hex) is accepted.
const file = (id: string) => {
  if (!/^ts_[a-f0-9]{8}$/.test(id)) throw new Error(`Unknown session_id "${String(id).slice(0, 40)}". Start one with start_taste_session.`);
  return path.join(SESSION_DIR, `${id}.json`);
};

export function loadSession(id: string): Session {
  const s = readJson<Session | null>(file(id), null);
  if (!s) throw new Error(`Unknown session_id "${id}". Start one with start_taste_session.`);
  return s;
}
export const saveSession = (s: Session) => writeJson(file(s.id), s);

export function listSessions(): Session[] {
  try {
    return fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith(".json")).map((f) => readJson<Session>(path.join(SESSION_DIR, f), null as any)).filter(Boolean)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch {
    return [];
  }
}

export function createSession(input: { query: string; category?: string; constraints?: Constraints; prefer?: string[]; avoid?: string[]; use_profile?: boolean }): Session {
  const profile = loadProfile();
  const explicit: Record<string, number> = {};
  for (const k of input.prefer ?? []) explicit[k] = 0.6;
  for (const k of input.avoid ?? []) explicit[k] = -1;
  return {
    id: "ts_" + crypto.randomBytes(4).toString("hex"),
    created_at: new Date().toISOString(),
    query: input.query,
    category: input.category ?? "kommode",
    constraints: { ...(input.use_profile === false ? {} : profile.constraints), ...(input.constraints ?? {}) },
    explicit,
    feedback: [],
    batches: [],
    top_history: [],
    committed: false,
    ...(input.use_profile === false ? { no_profile: true } : {}),
  };
}

export function modelFor(s: Session, opts: { useProfile?: boolean } = {}): TasteModel {
  const useProfile = opts.useProfile ?? !s.no_profile;
  const p = !useProfile ? { prior: {}, explicit: {} } : priorFor(loadProfile(), s.category);
  return new TasteModel({ feedback: s.feedback, explicit: { ...p.explicit, ...s.explicit }, prior: p.prior, lookup: getListing });
}

export function candidatePool(s: Session): Listing[] {
  return query(s.query, { constraints: s.constraints }).items;
}

/** Listings reserved for the one-shot human test set (eval/holdout.ts) are never shown on the board. */
export function holdoutIds(): Set<string> {
  return new Set(readJson<{ ids: string[] }>(path.join(DATA_DIR, "holdout", "set.json"), { ids: [] }).ids);
}

/** Latest signal per listing (users can change their mind). */
export function latestSignals(s: Session): Map<string, FeedbackEvent> {
  const m = new Map<string, FeedbackEvent>();
  for (const e of s.feedback) m.set(e.listing_id, e);
  return m;
}

export function nextBatch(s: Session, n = 8): Listing[] {
  const seen = new Set([...s.batches.flat(), ...holdoutIds()]);
  const pool = candidatePool(s).filter((l) => !seen.has(l.id));
  const batch = selectBatch(modelFor(s), pool, n, s.feedback.length);
  s.batches.push(batch.map((l) => l.id));
  return batch;
}

export function recommendations(s: Session, k = 3) {
  const model = modelFor(s);
  const sig = latestSignals(s);
  const pool = candidatePool(s).filter((l) => sig.get(l.id)?.signal !== "dislike");
  const boost: Record<string, number> = {};
  for (const [id, e] of sig) if (e.signal === "love") boost[id] = 0.25;
  const top = rankTop(model, pool, k, boost);
  const ids = top.map((l) => l.id);
  const prev = s.top_history.at(-1);
  if (!prev || prev.join() !== ids.join()) s.top_history.push(ids);
  return {
    items: top.map((l, i) => ({ rank: i + 1, listing: l, score: +model.score(l).toFixed(3), ...model.explain(l), seen: sig.has(l.id), signal: sig.get(l.id)?.signal ?? null })),
    confidence: confidence(s),
  };
}

/** The full ranked list behind the results loop (does not touch top_history). */
export function rankedList(s: Session, n = 30) {
  const model = modelFor(s);
  const sig = latestSignals(s);
  const pool = candidatePool(s).filter((l) => sig.get(l.id)?.signal !== "dislike");
  const boost: Record<string, number> = {};
  for (const [id, e] of sig) if (e.signal === "love") boost[id] = 0.25;
  return rankTop(model, pool, n, boost).map((l, i) => ({ rank: i + 1, listing: l, score: +model.score(l).toFixed(3), ...model.explain(l), signal: sig.get(l.id)?.signal ?? null }));
}

/** Heuristic convergence signal: enough evidence + top-3 stopped changing. */
export function confidence(s: Session): { level: "low" | "medium" | "high"; reason: string } {
  const n = s.feedback.filter((e) => e.signal !== "skip").length;
  const likes = s.feedback.filter((e) => e.signal === "like" || e.signal === "love").length;
  const h = s.top_history;
  const stable = h.length >= 2 && h.at(-1)!.filter((id) => h.at(-2)!.includes(id)).length >= 2;
  if (n >= 14 && likes >= 3 && stable) return { level: "high", reason: `${n} reactions, ${likes} likes, top picks stable` };
  if (n >= 8 && likes >= 2) return { level: "medium", reason: `${n} reactions, ${likes} likes${stable ? ", top picks stabilising" : ""}` };
  return { level: "low", reason: `only ${n} reactions / ${likes} likes so far` };
}

export function moodboard(s: Session) {
  const model = modelFor(s);
  const sig = latestSignals(s);
  const liked = [...sig.values()].filter((e) => e.signal === "love" || e.signal === "like").map((e) => ({ l: getListing(e.listing_id)!, love: e.signal === "love" })).filter((x) => x.l);
  const palette = [...new Set(liked.map((x) => x.l.transcription?.primary_color).filter(Boolean) as string[])].slice(0, 8);
  const top = model.topFeatures(8);
  const ev: Record<string, { pos: number; neg: number }> = model.evidence;
  return {
    pinned: liked.map((x) => ({ id: x.l.id, love: x.love })),
    palette,
    likes: top.likes,
    dislikes: top.dislikes,
    summary: describe(Object.fromEntries(Object.entries(ev).concat(Object.entries(s.explicit).map(([k, v]) => [k, v > 0 ? { pos: 2, neg: 0 } : { pos: 0, neg: 2 }])))),
  };
}

/** Compact, model-friendly text for tool results (no images; the UI fetches those separately). */
export function compactListing(l: Listing) {
  const t = l.transcription;
  return {
    id: l.id,
    title: l.title,
    price: l.price_type === "free" ? "zu verschenken" : l.price_eur == null ? "VB" : `${l.price_eur} €${l.price_type === "VB" ? " VB" : ""}`,
    location: l.location,
    looks_like: t?.summary ?? null,
    size_cm: t ? `${t.width_cm_est}×${t.height_cm_est}` : null,
    url: l.url,
  };
}

export function attributeChips(l: Listing) {
  return Object.keys(features(l))
    .filter((k) => !k.startsWith("drawers=") && !k.startsWith("vibe="))
    .map((k) => ({ key: k, label: label(k) }));
}
