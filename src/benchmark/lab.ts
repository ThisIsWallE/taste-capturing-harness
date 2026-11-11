/**
 * Benchmark lab glue: the taste-refinement step (one short board session the benchmark reuses)
 * and the latest benchmark results, re-scored against the current ground truth.
 */
import fs from "node:fs";
import path from "node:path";
import { getListing } from "../core/db.ts";
import { DATA_DIR, ROOT, readJson, writeJson } from "../core/store.ts";
import { createSession, latestSignals, loadSession, modelFor, moodboard, nextBatch, saveSession } from "../taste/session.ts";
import { scorePicks } from "./groundtruth.ts";

const CONFIG = () => path.join(DATA_DIR, "benchmark", "config.json");
interface LabConfig { taste_session_id?: string }
export const loadConfig = () => readJson<LabConfig>(CONFIG(), {});

/** Start the taste step: a fresh board session for "Kommode" that ignores the long-term profile. */
export function startTasteSession() {
  const s = createSession({ query: "Kommode", category: "kommode", use_profile: false });
  nextBatch(s, 8);
  saveSession(s);
  writeJson(CONFIG(), { ...loadConfig(), taste_session_id: s.id });
  return tasteStatus();
}

/** What the taste step learned, in the words the agents get. */
export function tasteSummary(sessionId: string) {
  const s = loadSession(sessionId);
  const top = modelFor(s, { useProfile: false }).topFeatures(6);
  const mb = moodboard(s);
  const likes = top.likes.map((x) => x.label).join(", ");
  const dislikes = top.dislikes.map((x) => x.label).join(", ");
  return {
    reactions: latestSignals(s).size,
    text: `${mb.summary}${likes ? ` Likes: ${likes}.` : ""}${dislikes ? ` Dislikes: ${dislikes}.` : ""}`.trim(),
  };
}

export function tasteStatus() {
  const id = loadConfig().taste_session_id;
  if (!id) return { session_id: null };
  try {
    return { session_id: id, ...tasteSummary(id) };
  } catch {
    return { session_id: null };
  }
}

/** Latest eval/results/taste-benchmark-*.json, with every shortlist scored against today's ground truth. */
export function latestResults() {
  const dir = path.join(ROOT, "eval", "results");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("taste-benchmark-") && f.endsWith(".json")).sort() : [];
  if (!files.length) return { file: null, runs: [] };
  const data = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8"));
  const card = (id: string) => { const l = getListing(id); return l ? { id, title: l.title, price: l.price_eur, image: l.images.find((i) => i.startsWith("/")) ?? null } : { id, title: "(unknown listing)", price: null, image: null }; };
  return { file: files[files.length - 1], ...data, runs: data.runs.map((r: any) => ({ ...r, score: scorePicks(r.picks), cards: r.picks.map(card) })) };
}
