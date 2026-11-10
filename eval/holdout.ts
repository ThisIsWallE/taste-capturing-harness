/**
 * One-shot human test set ("only do the test set once").
 *
 *   npm run holdout -- create [--n 30]     1. sample a diverse held-out set (never shown on the swipe board)
 *   open http://localhost:3000/holdout     2. rate every item ONCE (labels are frozen after saving)
 *   … run a normal taste session …         3. in Claude or on /board
 *   npm run holdout -- score <session_id>  4. rank the held-out items with the learned taste and compare to your labels
 *
 * Because the held-out items were never swiped, this measures generalisation of your captured taste,
 * not memorisation. Baselines: newest-first (what the website shows), agent relevance without taste, random.
 */
import fs from "node:fs";
import path from "node:path";
import { allListings, query } from "../src/core/db.ts";
import { DATA_DIR, readJson, writeJson } from "../src/core/store.ts";
import type { Listing } from "../src/core/types.ts";
import { loadSession, modelFor } from "../src/taste/session.ts";

export const HOLDOUT_DIR = path.join(DATA_DIR, "holdout");
const SET = path.join(HOLDOUT_DIR, "set.json");
const LABELS = path.join(HOLDOUT_DIR, "labels.json");

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "create") {
  if (fs.existsSync(LABELS)) throw new Error("Labels already exist — the test set is frozen. Delete data/holdout/ only if you really want to start over.");
  const n = Number(rest[rest.indexOf("--n") + 1]) || 30;
  const pool = query("Kommode").items;
  // stratified by style so every aesthetic is represented
  const byStyle = new Map<string, Listing[]>();
  for (const l of pool) (byStyle.get(l.transcription!.style) ?? byStyle.set(l.transcription!.style, []).get(l.transcription!.style)!).push(l);
  const picked: Listing[] = [];
  let i = 0;
  while (picked.length < n && i < 50) {
    for (const [, ls] of byStyle) if (ls[i] && picked.length < n) picked.push(ls[i]);
    i++;
  }
  writeJson(SET, { created_at: new Date().toISOString(), ids: picked.map((l) => l.id) });
  console.log(`Held out ${picked.length} listings → ${SET}. Now rate them once at http://localhost:${process.env.PORT ?? 3000}/holdout`);
} else if (cmd === "score") {
  const sid = rest[0];
  if (!sid) throw new Error("usage: npm run holdout -- score <session_id>");
  const set = readJson<{ ids: string[] } | null>(SET, null);
  const labels = readJson<{ ratings: Record<string, number> } | null>(LABELS, null);
  if (!set || !labels) throw new Error("Create the set and save your labels first.");
  const s = loadSession(sid);
  const model = modelFor(s);
  const items = set.ids.map((id) => allListings().find((l) => l.id === id)!).filter(Boolean);
  const rel = (l: Listing) => labels.ratings[l.id] ?? 0;
  const dcg = (ls: Listing[], k: number) => ls.slice(0, k).reduce((a, l, i) => a + (2 ** rel(l) - 1) / Math.log2(i + 2), 0);
  const ideal = [...items].sort((a, b) => rel(b) - rel(a));
  const ndcg = (ls: Listing[], k = 3) => dcg(ls, k) / (dcg(ideal, k) || 1);
  const p3 = (ls: Listing[]) => ls.slice(0, 3).filter((l) => rel(l) >= 4).length / 3;
  const rankings: Record<string, Listing[]> = {
    "Taste harness (your session)": [...items].sort((a, b) => model.score(b) - model.score(a)),
    "Website: newest first": [...items].sort((a, b) => b.posted_at.localeCompare(a.posted_at)),
    "Agent without taste (relevance)": query("Kommode").items.filter((l) => set.ids.includes(l.id)),
  };
  // random baseline: expectation over 2000 shuffles
  let rn = 0, rp = 0;
  for (let t = 0; t < 2000; t++) {
    const sh = [...items].sort(() => Math.random() - 0.5);
    rn += ndcg(sh); rp += p3(sh);
  }
  const lines = [
    `# Holdout result — session ${sid}`, "",
    `${items.length} held-out listings, rated once by you (1–5). Session: "${s.query}", ${s.feedback.length} reactions.`, "",
    "| Ranking | nDCG@3 | Precision@3 (rated ≥4) | Its top 3 |", "|---|---|---|---|",
    ...Object.entries(rankings).map(([k, ls]) => `| ${k} | ${ndcg(ls).toFixed(2)} | ${Math.round(p3(ls) * 100)}% | ${ls.slice(0, 3).map((l) => `${l.title} (${rel(l)}★)`).join("; ")} |`),
    `| Random (expected) | ${(rn / 2000).toFixed(2)} | ${Math.round((rp / 2000) * 100)}% | |`, "",
  ];
  const out = lines.join("\n");
  fs.writeFileSync(path.join(HOLDOUT_DIR, `report-${sid}.md`), out);
  console.log(out);
} else {
  console.log("usage: npm run holdout -- create [--n 30] | score <session_id>");
}
