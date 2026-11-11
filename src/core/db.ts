/**
 * The "agent-first shopping database": an in-memory index over listings.json.
 * Two access paths:
 *  - humanSearch(): what the marketplace website does (keyword match, newest first, 25 per page)
 *  - query(): what an agent gets (keyword + structured attribute filters + hard constraints, no pagination needed)
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./store.ts";
import type { Constraints, Listing } from "./types.ts";

let cache: { mtime: number; listings: Listing[]; byId: Map<string, Listing> } | null = null;
const FILE = () => path.join(DATA_DIR, "listings.json");

export function allListings(): Listing[] {
  const file = FILE();
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    throw new Error(`No database found at ${file}. Run "npm run seed" first.`);
  }
  if (!cache || cache.mtime !== mtime) {
    let listings = JSON.parse(fs.readFileSync(file, "utf8")) as Listing[];
    // Synthetic seed data is hidden by default; set INCLUDE_SYNTHETIC=1 to bring it back (benchmarks/tests).
    if (!process.env.INCLUDE_SYNTHETIC) {
      const real = listings.filter((l) => l.source !== "synthetic");
      if (real.length) listings = real;
    }
    cache = { mtime, listings, byId: new Map(listings.map((l) => [l.id, l])) };
  }
  return cache.listings;
}

export function getListing(id: string): Listing | undefined {
  allListings();
  return cache!.byId.get(id);
}

const norm = (s: string) =>
  s.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss");

/** Common English->German product words so "commode"/"dresser" find "Kommode". */
const SYNONYMS: Record<string, string[]> = {
  commode: ["kommode"], dresser: ["kommode"], "chest of drawers": ["kommode"], sideboard: ["sideboard", "kommode"],
  drawers: ["schublade", "kommode"], kommoden: ["kommode"],
};

/** Query words that name a product category; a query that names one only searches that category. */
const CATEGORY_WORDS: Record<string, string[]> = {
  kommode: ["kommode"], sideboard: ["kommode"], dresser: ["kommode"], commode: ["kommode"],
  lampe: ["lampe"], leuchte: ["lampe"], lamp: ["lampe"], stehlampe: ["lampe"], tischlampe: ["lampe"], haengelampe: ["lampe"],
  couchtisch: ["couchtisch", "beistelltisch"], beistelltisch: ["beistelltisch", "couchtisch"], "coffee table": ["couchtisch", "beistelltisch"], "side table": ["beistelltisch", "couchtisch"],
  teppich: ["teppich"], rug: ["teppich"], carpet: ["teppich"], laeufer: ["teppich"],
};

export function categoriesFor(q: string): Set<string> | null {
  const n = norm(q);
  const out = new Set<string>();
  for (const [w, cats] of Object.entries(CATEGORY_WORDS)) if (new RegExp(`\\b${w}`).test(n)) cats.forEach((c) => out.add(c));
  return out.size ? out : null;
}

export function tokenize(q: string): string[] {
  const n = norm(q).trim();
  const out = new Set<string>();
  for (const [k, v] of Object.entries(SYNONYMS)) if (n.includes(k)) v.forEach((x) => out.add(x));
  for (const t of n.split(/[^a-z0-9-]+/).filter((t) => t.length > 2)) out.add(SYNONYMS[t]?.[0] ?? t);
  return [...out];
}

export function listingText(l: Listing): string {
  const t = l.transcription;
  return norm(
    [l.title, l.description, l.category, t?.summary ?? "", t ? [t.style, t.color_family, t.material, t.finish, t.era, t.legs, t.handles, ...t.vibe_tags].join(" ") : ""].join(" "),
  );
}

/** Keyword relevance: fraction of query tokens found (title hits weigh double). */
export function keywordScore(l: Listing, tokens: string[]): number {
  if (!tokens.length) return 1;
  const text = listingText(l);
  const title = norm(l.title);
  let s = 0;
  for (const t of tokens) {
    if (title.includes(t)) s += 2;
    else if (text.includes(t)) s += 1;
  }
  return s / (2 * tokens.length);
}

export function satisfies(l: Listing, c: Constraints = {}): boolean {
  const t = l.transcription;
  if (c.max_price != null && (l.price_eur ?? Infinity) > c.max_price) return false;
  if (c.min_price != null && (l.price_eur ?? 0) < c.min_price) return false;
  if (c.max_width_cm != null && t && t.width_cm_est > c.max_width_cm) return false;
  if (c.max_height_cm != null && t && t.height_cm_est > c.max_height_cm) return false;
  if (c.location && !norm(l.location).includes(norm(c.location))) return false;
  if (c.exclude_conditions?.length && t && c.exclude_conditions.includes(t.condition)) return false;
  return true;
}

/** What the human website does. */
export function humanSearch(q: string, page = 1, perPage = 25, opts: { min?: number; max?: number } = {}) {
  const tokens = tokenize(q);
  const matching = allListings().filter((l) => !tokens.length || tokens.some((t) => norm(l.title + " " + l.description).includes(t)));
  const facets: Record<string, number> = {};
  for (const l of matching) facets[l.category] = (facets[l.category] ?? 0) + 1;
  const hits = matching
    .filter((l) => (opts.min == null || (l.price_eur ?? 0) >= opts.min) && (opts.max == null || (l.price_eur ?? Infinity) <= opts.max))
    .sort((a, b) => b.posted_at.localeCompare(a.posted_at));
  return { total: hits.length, page, pages: Math.max(1, Math.ceil(hits.length / perPage)), facets, items: hits.slice((page - 1) * perPage, page * perPage) };
}

/** What the agent does: one call, structured filters, relevance-ranked, only real products (with a transcription). */
export function query(q: string, opts: { constraints?: Constraints; attributes?: Record<string, string>; limit?: number } = {}) {
  const tokens = tokenize(q);
  const attrs = Object.entries(opts.attributes ?? {});
  const cats = categoriesFor(q);
  const hits = allListings()
    .filter((l) => l.transcription && (!cats || cats.has(l.category)))
    .map((l) => ({ l, score: keywordScore(l, tokens) }))
    .filter(({ l, score }) => score > 0 && satisfies(l, opts.constraints))
    .filter(({ l }) => attrs.every(([k, v]) => String((l.transcription as any)[k]) === v || (k === "vibe" && l.transcription!.vibe_tags.includes(v as any))))
    .sort((a, b) => b.score - a.score || b.l.posted_at.localeCompare(a.l.posted_at));
  return { total: hits.length, items: hits.slice(0, opts.limit ?? hits.length).map((h) => h.l) };
}
