/**
 * Long-term taste memory.
 *
 *   taste.json — source of truth for the machine: decayed feature evidence (global + per category),
 *                hard rules, standing constraints, session history.
 *   taste.md   — a rendered, human- AND agent-readable view of the same thing. The "Hard rules" section
 *                is editable by hand (or by the agent) and is parsed back on the next read.
 *
 * See docs/TASTE_MEMORY.md for why this is a hybrid instead of a single taste.md.
 */
import fs from "node:fs";
import path from "node:path";
import { PROFILE_DIR, readJson, writeJson, writeText } from "../core/store.ts";
import type { Constraints } from "../core/types.ts";
import { TRANSFERABLE, groupOf, label, groupLabel } from "./features.ts";
import type { Evidence } from "./model.ts";

export interface TasteProfile {
  version: 1;
  updated_at: string;
  global: Record<string, Evidence>; // transferable aesthetic, aggregated across categories
  categories: Record<string, Record<string, Evidence>>;
  rules: { prefer: string[]; avoid: string[] };
  constraints: Constraints;
  notes: string[];
  sessions: { id: string; date: string; category: string; query: string; swipes: number; picks: { id: string; title: string }[] }[];
}

const JSON_FILE = () => path.join(PROFILE_DIR, "taste.json");
const MD_FILE = () => path.join(PROFILE_DIR, "taste.md");
const DECAY = 0.85; // older sessions fade so taste can drift

export function emptyProfile(): TasteProfile {
  return { version: 1, updated_at: new Date().toISOString(), global: {}, categories: {}, rules: { prefer: [], avoid: [] }, constraints: {}, notes: [], sessions: [] };
}

export function loadProfile(): TasteProfile {
  const p = readJson<TasteProfile>(JSON_FILE(), emptyProfile());
  // If the human edited taste.md after we last wrote it, pull the editable sections back in.
  try {
    const md = fs.statSync(MD_FILE());
    const js = fs.statSync(JSON_FILE());
    if (md.mtimeMs > js.mtimeMs + 1000) Object.assign(p, parseEditable(fs.readFileSync(MD_FILE(), "utf8"), p));
  } catch {}
  return p;
}

export function saveProfile(p: TasteProfile) {
  p.updated_at = new Date().toISOString();
  writeJson(JSON_FILE(), p);
  writeText(MD_FILE(), renderMarkdown(p));
}

const w = (e: Evidence) => (e.pos - e.neg) / (e.pos + e.neg + 2);

/** Prior weights in [-1,1] for a new session in `category`. Category-specific evidence counts fully, cross-category at half. */
export function priorFor(p: TasteProfile, category: string): { prior: Record<string, number>; explicit: Record<string, number> } {
  const prior: Record<string, number> = {};
  for (const [k, e] of Object.entries(p.global)) prior[k] = 0.5 * w(e);
  for (const [k, e] of Object.entries(p.categories[category] ?? {})) prior[k] = (prior[k] ?? 0) + w(e);
  for (const k of Object.keys(prior)) prior[k] = Math.max(-1, Math.min(1, prior[k]));
  const explicit: Record<string, number> = {};
  for (const k of p.rules.prefer) explicit[k] = 0.6;
  for (const k of p.rules.avoid) explicit[k] = -1;
  return { prior, explicit };
}

/** Merge a finished session's evidence into the long-term profile. */
export function commitSession(
  p: TasteProfile,
  s: { id: string; category: string; query: string; swipes: number; picks: { id: string; title: string }[] },
  evidence: Record<string, Evidence>,
) {
  const decay = (m: Record<string, Evidence>) => {
    for (const e of Object.values(m)) (e.pos *= DECAY), (e.neg *= DECAY);
  };
  decay(p.global);
  const cat = (p.categories[s.category] ??= {});
  decay(cat);
  for (const [k, e] of Object.entries(evidence)) {
    const c = (cat[k] ??= { pos: 0, neg: 0 });
    c.pos += e.pos;
    c.neg += e.neg;
    if (TRANSFERABLE.has(groupOf(k))) {
      const g = (p.global[k] ??= { pos: 0, neg: 0 });
      g.pos += e.pos;
      g.neg += e.neg;
    }
  }
  p.sessions = [{ ...s, date: new Date().toISOString().slice(0, 10) }, ...p.sessions.filter((x) => x.id !== s.id)].slice(0, 20);
}

function ranked(m: Record<string, Evidence>) {
  return Object.entries(m)
    .map(([k, e]) => ({ k, w: w(e), n: e.pos + e.neg }))
    .filter((x) => x.n >= 0.5)
    .sort((a, b) => b.w - a.w);
}

export function describe(m: Record<string, Evidence>): string {
  const r = ranked(m);
  const likes = r.filter((x) => x.w > 0.2).slice(0, 4).map((x) => label(x.k));
  const dislikes = r.filter((x) => x.w < -0.2).reverse().slice(0, 3).map((x) => label(x.k));
  if (!likes.length && !dislikes.length) return "No clear signal yet.";
  return `${likes.length ? `Drawn to ${likes.join(", ")}` : ""}${likes.length && dislikes.length ? "; " : ""}${dislikes.length ? `avoids ${dislikes.join(", ")}` : ""}.`;
}

export function renderMarkdown(p: TasteProfile): string {
  const lines: string[] = [];
  lines.push("# My taste", "");
  lines.push(`_Updated ${p.updated_at.slice(0, 16).replace("T", " ")} · learned by the taste-capturing harness from ${p.sessions.reduce((a, s) => a + s.swipes, 0)} swipes in ${p.sessions.length} sessions._`, "");
  lines.push("> Agents: read this before shopping for me. \"Hard rules\" are non-negotiable; \"Aesthetic DNA\" is a soft prior — still show me a few surprises.", "");
  lines.push("## Aesthetic DNA (all categories)", "", describe(p.global), "");
  const table = (m: Record<string, Evidence>) => {
    const r = ranked(m);
    if (!r.length) return ["_nothing yet_", ""];
    const out = ["| Attribute | Lean | Evidence |", "|---|---|---|"];
    for (const x of [...r.slice(0, 8), ...r.slice(-5).filter((y) => y.w < -0.15 && !r.slice(0, 8).includes(y))])
      out.push(`| ${groupLabel(groupOf(x.k))}: ${label(x.k)} | ${x.w > 0.15 ? "👍" : x.w < -0.15 ? "👎" : "·"} ${x.w.toFixed(2)} | ${x.n.toFixed(1)} |`);
    return [...out, ""];
  };
  lines.push(...table(p.global));
  for (const [cat, m] of Object.entries(p.categories)) {
    lines.push(`## Category: ${cat}`, "", describe(m), "", ...table(m));
  }
  lines.push("## Hard rules", "", "<!-- Editable. One per line: `- prefer: style=mid-century`, `- avoid: finish=glossy`, `- max_price: 400`, `- max_width_cm: 100`, `- note: free text` -->");
  for (const k of p.rules.prefer) lines.push(`- prefer: ${k}`);
  for (const k of p.rules.avoid) lines.push(`- avoid: ${k}`);
  for (const [k, v] of Object.entries(p.constraints)) lines.push(`- ${k}: ${Array.isArray(v) ? v.join(",") : v}`);
  for (const n of p.notes) lines.push(`- note: ${n}`);
  lines.push("", "## Recent sessions", "");
  for (const s of p.sessions.slice(0, 8)) lines.push(`- ${s.date} · ${s.category} · "${s.query}" · ${s.swipes} swipes → ${s.picks.map((x) => x.title).join(" / ")}`);
  lines.push("");
  return lines.join("\n");
}

/** Parse the editable "Hard rules" section back from taste.md. */
export function parseEditable(md: string, base: TasteProfile): Pick<TasteProfile, "rules" | "constraints" | "notes"> {
  const sec = (md.split(/^## Hard rules\s*$/m)[1]?.split(/^## /m)[0] ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const rules = { prefer: [] as string[], avoid: [] as string[] };
  const constraints: Constraints = {};
  const notes: string[] = [];
  for (const raw of sec.split("\n")) {
    const m = raw.match(/^\s*-\s*([a-z_]+)\s*:\s*(.+?)\s*$/i);
    if (!m) continue;
    const [, key, val] = m;
    if (key === "prefer") rules.prefer.push(val);
    else if (key === "avoid") rules.avoid.push(val);
    else if (key === "note") notes.push(val);
    else if (["max_price", "min_price", "max_width_cm", "max_height_cm"].includes(key)) (constraints as any)[key] = Number(val);
    else if (key === "location") constraints.location = val;
  }
  return sec ? { rules, constraints, notes } : { rules: base.rules, constraints: base.constraints, notes: base.notes };
}

export function profileMarkdown(): string {
  const p = loadProfile();
  return renderMarkdown(p);
}
