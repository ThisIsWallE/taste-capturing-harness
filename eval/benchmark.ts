/**
 * Offline benchmark with simulated shoppers ("personas") whose hidden taste we know.
 * Lets us iterate on the harness WITHOUT burning the one-shot human test set (eval/holdout.ts).
 *
 *   npm run benchmark                 # 6 personas × 5 seeds, writes eval/results.md
 *
 * Compared strategies (quality = overlap of the final top 3 with the persona's true top 10):
 *   A. human website     — keyword search, newest first, take the first 3
 *   B. agent, no taste   — one structured query, take the 3 most relevant
 *   C. harness, random   — swipes on RANDOM cards (ablation: no active learning)
 *   D. harness           — swipes on actively selected cards (this project)
 * Time: server time per tool call is measured; human swipe time and computer-use page time are modelled
 * with the assumptions printed in the report.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.TASTE_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "taste-bench-")); // no long-term prior
const { allListings, humanSearch, query } = await import("../src/core/db.ts");
const { features } = await import("../src/taste/features.ts");
const { createSession, nextBatch, recommendations } = await import("../src/taste/session.ts");
type Listing = import("../src/core/types.ts").Listing;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUNDS = 4, BATCH = 8, SEEDS = 5;
const SECONDS_PER_SWIPE = 1.5; // human, on the board
const CU_SECONDS_PER_PAGE = 25; // computer use: screenshot + reasoning + scroll for 25 results
const CU_SECONDS_PER_DETAIL = 12; // open a listing to look at photos

const PERSONAS: { name: string; w: Record<string, number>; max_price?: number }[] = [
  { name: "Mid-century purist", w: { "style=mid-century": 2, "legs=tapered": 1.2, "color=dark-wood": 1, "finish=oiled": 0.6, "color=white": -1, "finish=glossy": -1.2, "material=particle-board": -1.5 } },
  { name: "Scandi minimalist", w: { "style=scandinavian": 2, "color=light-wood": 1.2, "vibe=minimal": 0.8, "handles=leather-tabs": 0.6, "style=antique-baroque": -2, "finish=glossy": -0.8, "color=black": -0.6 } },
  { name: "Romantic shabby-chic", w: { "style=shabby-chic": 2, "color=pastel": 1.2, "finish=distressed": 0.8, "style=industrial": -1.5, "color=black": -1, "style=modern-minimal": -0.8 } },
  { name: "Industrial loft", w: { "style=industrial": 2, "color=black": 1, "material=metal": 1, "legs=hairpin": 0.8, "color=pastel": -1.5, "style=shabby-chic": -1.2 } },
  { name: "Boho / rattan", w: { "style=boho-rattan": 2, "material=rattan": 1.5, "vibe=cozy": 0.8, "color=light-wood": 0.5, "color=black": -1, "finish=glossy": -1 } },
  { name: "Student on a budget", max_price: 90, w: { "style=basic-flatpack": 0.8, "size=small": 1, "condition=needs-work": -1.2, "color=white": 0.6, "style=antique-baroque": -1 } },
];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

function utilityFn(p: (typeof PERSONAS)[number], seed: number) {
  const r = rng(seed);
  const noise = new Map<string, number>();
  return (l: Listing) => {
    if (!noise.has(l.id)) noise.set(l.id, 0.35 * gauss(r));
    const f = features(l);
    let u = noise.get(l.id)!;
    for (const [k, x] of Object.entries(f)) u += (p.w[k] ?? 0) * x;
    return u;
  };
}

function evaluateTop3(top: Listing[], truth: Set<string>) {
  return top.filter((l) => truth.has(l.id)).length / 3;
}

const rows: any[] = [];
for (const p of PERSONAS) {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const U = utilityFn(p, seed * 101 + p.name.length);
    const constraints = p.max_price ? { max_price: p.max_price } : {};
    const pool = query("Kommode", { constraints }).items;
    const ranked = [...pool].sort((a, b) => U(b) - U(a));
    const truth = new Set(ranked.slice(0, 10).map((l) => l.id));
    const utils = ranked.map(U);
    const q = (x: number) => utils[Math.floor(x * (utils.length - 1))];
    const loveT = q(0.04), likeT = q(0.3); // top 4% love, top 30% like
    const r = rng(seed * 7);
    const react = (l: Listing) => {
      const u = U(l) + 0.15 * gauss(r); // the user is a bit inconsistent
      if (u >= loveT) return { listing_id: l.id, signal: "love" as const };
      if (u >= likeT) return { listing_id: l.id, signal: "like" as const };
      // 30% of dislikes come with a reason: the attribute the persona hates most on this item
      const worst = Object.keys(features(l)).sort((a, b) => (p.w[a] ?? 0) - (p.w[b] ?? 0))[0];
      return { listing_id: l.id, signal: "dislike" as const, ...(r() < 0.3 && (p.w[worst] ?? 0) < 0 ? { reasons: [worst] } : {}) };
    };

    // A. human website: newest first, keyword match (includes noise listings), filter by budget like a human would
    const human = humanSearch("Kommode", 1, 10_000).items.filter((l) => l.transcription && (!p.max_price || (l.price_eur ?? 0) <= p.max_price));
    const humanTop = human.slice(0, 3);
    // how far must a human (or computer-use agent) scroll to have SEEN 3 of the true top-10?
    let seen = 0, pos = 0;
    for (const l of humanSearch("Kommode", 1, 10_000).items) {
      pos++;
      if (truth.has(l.id) && ++seen === 3) break;
    }
    const pagesToScroll = Math.ceil(pos / 25);

    // B. agent, no taste
    const agentTop = query("Kommode", { constraints, limit: 3 }).items;

    // C/D. harness
    const run = (active: boolean) => {
      const s = createSession({ query: "Kommode", constraints, use_profile: false });
      const curve: number[] = [];
      let ms = 0;
      const rr = rng(seed * 13);
      for (let round = 0; round < ROUNDS; round++) {
        const t0 = performance.now();
        let batch: Listing[];
        if (active) batch = nextBatch(s, BATCH);
        else {
          const seenIds = new Set(s.batches.flat());
          batch = pool.filter((l) => !seenIds.has(l.id)).sort(() => rr() - 0.5).slice(0, BATCH);
          s.batches.push(batch.map((l) => l.id));
        }
        ms += performance.now() - t0;
        for (const l of batch) s.feedback.push({ ...react(l), at: "" });
        const t1 = performance.now();
        const rec = recommendations(s, 3);
        ms += performance.now() - t1;
        curve.push(evaluateTop3(rec.items.map((i) => i.listing), truth));
      }
      return { curve, ms };
    };
    const random = run(false);
    const active = run(true);
    rows.push({
      persona: p.name, seed,
      human: evaluateTop3(humanTop, truth), agent: evaluateTop3(agentTop, truth),
      random: random.curve, active: active.curve, activeMs: active.ms, pagesToScroll, scrollPos: pos,
    });
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const lines: string[] = [];
lines.push("# Benchmark: simulated shoppers", "");
lines.push(`Catalog: ${allListings().length} listings · ${PERSONAS.length} personas × ${SEEDS} seeds · ${ROUNDS} rounds × ${BATCH} cards.`, "");
lines.push("**Metric:** precision@3 = share of the final top 3 that are among the persona's true top 10 (by hidden utility).", "");
lines.push("| Persona | Human site (newest first) | Agent, no taste | Harness, random cards (r1→r4) | Harness, active (r1→r4) | Human must scroll to see 3 of top-10 |");
lines.push("|---|---|---|---|---|---|");
for (const p of PERSONAS) {
  const rs = rows.filter((r) => r.persona === p.name);
  const curve = (k: "random" | "active") => Array.from({ length: ROUNDS }, (_, i) => pct(mean(rs.map((r) => r[k][i])))).join(" → ");
  lines.push(`| ${p.name} | ${pct(mean(rs.map((r) => r.human)))} | ${pct(mean(rs.map((r) => r.agent)))} | ${curve("random")} | ${curve("active")} | ${Math.round(mean(rs.map((r) => r.scrollPos)))} listings (~${Math.round(mean(rs.map((r) => r.pagesToScroll)))} pages) |`);
}
const all = (k: "random" | "active", i: number) => mean(rows.map((r) => r[k][i]));
lines.push(`| **All** | **${pct(mean(rows.map((r) => r.human)))}** | **${pct(mean(rows.map((r) => r.agent)))}** | **${Array.from({ length: ROUNDS }, (_, i) => pct(all("random", i))).join(" → ")}** | **${Array.from({ length: ROUNDS }, (_, i) => pct(all("active", i))).join(" → ")}** | |`, "");

const pages = mean(rows.map((r) => r.pagesToScroll));
const swipes = 2 * BATCH; // two rounds is usually where the curve flattens
const harnessSec = swipes * SECONDS_PER_SWIPE + mean(rows.map((r) => r.activeMs)) / 1000;
const cuSec = pages * CU_SECONDS_PER_PAGE + 3 * CU_SECONDS_PER_DETAIL;
lines.push("## Time to a shortlist", "");
lines.push("| | Time | Notes |", "|---|---|---|");
lines.push(`| Agent-first + harness (2 rounds) | ~${Math.round(harnessSec)} s | ${swipes} swipes × ${SECONDS_PER_SWIPE} s + ${Math.round(mean(rows.map((r) => r.activeMs)))} ms server time for ${ROUNDS} rounds |`);
lines.push(`| Computer use on the human site | ~${Math.round(cuSec / 60)} min | scroll ~${pages.toFixed(1)} pages × ${CU_SECONDS_PER_PAGE} s + open 3 listings × ${CU_SECONDS_PER_DETAIL} s — and it still needs to be told what the user likes |`);
lines.push(`| Computer use, read everything | ~${Math.round((humanSearch("Kommode").pages * CU_SECONDS_PER_PAGE) / 60)} min | all ${humanSearch("Kommode").pages} pages |`, "");
lines.push("_Assumptions are modelled, not measured; replace them with your own stopwatch numbers from a real computer-use run._", "");
const out = lines.join("\n");
fs.writeFileSync(path.join(HERE, "results.md"), out);
console.log(out);
