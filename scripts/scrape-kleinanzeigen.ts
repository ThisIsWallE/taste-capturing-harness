/**
 * Small, polite scraper for a Kleinanzeigen search (study use, low volume — check the site's terms first).
 * Run this on your own machine; some cloud sandboxes cannot reach the site.
 *
 *   npm run scrape -- "https://www.kleinanzeigen.de/s-muenchen/kommode/k0l6411" --pages 3 --details
 *   npm run scrape -- <url> --pages 2 --merge        # also append to data/listings.json (transcription = null)
 *   npm run transcribe                                # then let Claude describe the photos
 *
 * Output: data/raw/kleinanzeigen-<timestamp>.json, images in data/images/ka-<id>.jpg
 */
import fs from "node:fs";
import path from "node:path";
import * as cheerio from "cheerio";
import { DATA_DIR, readJson, writeJson } from "../src/core/store.ts";
import type { Listing } from "../src/core/types.ts";

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith("http")) ?? "https://www.kleinanzeigen.de/s-muenchen/kommode/k0l6411";
const pages = Number(args[args.indexOf("--pages") + 1] ?? 1) || 1;
const details = args.includes("--details");
const merge = args.includes("--merge");
const catArg = args.includes("--category") ? args[args.indexOf("--category") + 1] : undefined;
if (args.includes("--category") && (!catArg || catArg.startsWith("--"))) throw new Error("--category needs a value, e.g. --category lampe");
const category = catArg ?? "kommode";
const DELAY_MS = 1500;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36 (study project)";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Page 1: /s-muenchen/kommode/k0l6411  →  page n: /s-muenchen/seite:n/kommode/k0l6411 */
function pageUrl(base: string, n: number) {
  if (n === 1) return base;
  const u = new URL(base);
  const parts = u.pathname.split("/").filter(Boolean);
  parts.splice(1, 0, `seite:${n}`);
  u.pathname = "/" + parts.join("/");
  return u.toString();
}

async function get(u: string) {
  const res = await fetch(u, { headers: { "user-agent": UA, "accept-language": "de-DE,de;q=0.9" } });
  if (!res.ok) throw new Error(`${res.status} for ${u}`);
  return res.text();
}

function parsePrice(t: string): Pick<Listing, "price_eur" | "price_type"> {
  const s = t.replace(/\s+/g, " ").trim();
  if (/verschenken/i.test(s)) return { price_eur: 0, price_type: "free" };
  const n = s.match(/([\d.]+)\s*€/);
  return { price_eur: n ? Number(n[1].replace(/\./g, "")) : null, price_type: /VB/.test(s) ? "VB" : "fixed" };
}

function parseDate(t: string): string {
  const s = t.trim();
  const today = new Date();
  if (/heute/i.test(s)) return today.toISOString().slice(0, 10);
  if (/gestern/i.test(s)) return new Date(today.getTime() - 86400000).toISOString().slice(0, 10);
  const m = s.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : today.toISOString().slice(0, 10);
}

/** Upgrade thumbnail URLs to a larger rendition. */
const bigger = (src: string) => src.replace(/\?rule=\$_\d+\.(JPG|AUTO)/i, "?rule=$_59.AUTO");

function parseSearch(html: string): Listing[] {
  const $ = cheerio.load(html);
  const out: Listing[] = [];
  // Covers both the legacy markup (article.aditem, BEM classes) and the 2026 Tailwind markup (article[data-adid]).
  $("article[data-adid]").each((_, el) => {
    const a = $(el);
    const id = a.attr("data-adid");
    const href = a.attr("data-href") ?? a.find("a.ellipsis").attr("href") ?? a.find("h3 a, h2 a").attr("href");
    if (!id || !href) return;
    const clean = (s: string) => s.replace(/\s+/g, " ").trim();
    const title = clean(a.find("a.ellipsis").first().text()) || clean(a.find("h3, h2").first().text());
    const img = a.find(".imagebox").attr("data-imgsrc") ?? a.find(".imagebox img").attr("src") ?? a.find("img").attr("src");
    const legacyDate = a.find(".aditem-main--top--right").text();
    const dateText = legacyDate.trim() ? legacyDate : (clean(a.text()).match(/(Heute|Gestern)|\d{2}\.\d{2}\.\d{4}/i)?.[0] ?? "");
    out.push({
      id: `ka-${id}`,
      source: "kleinanzeigen",
      url: new URL(href, "https://www.kleinanzeigen.de").toString(),
      title,
      description: (a.find(".aditem-main--middle--description").text() || a.find("p.text-onSurfaceSubdued").first().text()).trim(),
      ...parsePrice(a.find(".aditem-main--middle--price-shipping--price").text() || a.find("p.text-title3").first().text()),
      location: clean(a.find(".aditem-main--top--left").text() || a.find('svg[data-title="locationOutline"]').parent().find("span").first().text()),
      posted_at: parseDate(dateText),
      category,
      images: img ? [bigger(img)] : [],
      transcription: null,
    });
  });
  return out;
}

function parseDetail(html: string, l: Listing) {
  const $ = cheerio.load(html);
  const desc = $("#viewad-description-text").text().replace(/\s+\n/g, "\n").trim();
  if (desc) l.description = desc;
  const imgs = new Set<string>();
  $(".galleryimage-element img, #viewad-image").each((_, e) => {
    const s = $(e).attr("data-imgsrc") ?? $(e).attr("src");
    if (s?.startsWith("http")) imgs.add(bigger(s));
  });
  if (imgs.size) l.images = [...imgs].slice(0, 4);
}

async function downloadImage(l: Listing) {
  const src = l.images[0];
  if (!src?.startsWith("http")) return;
  const res = await fetch(src, { headers: { "user-agent": UA } });
  if (!res.ok) return;
  const file = path.join(DATA_DIR, "images", `${l.id}.jpg`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  l.images = [`/images/${l.id}.jpg`, ...l.images]; // local copy first, remote URLs kept for reference
}

const all: Listing[] = [];
for (let p = 1; p <= pages; p++) {
  const u = pageUrl(url, p);
  console.error(`page ${p}: ${u}`);
  const items = parseSearch(await get(u));
  console.error(`  ${items.length} ads`);
  if (!items.length) break;
  const have = new Set(all.map((l) => l.id));
  all.push(...items.filter((l) => !have.has(l.id))); // promoted ads repeat across pages
  await sleep(DELAY_MS);
}
for (const l of all) {
  if (details) {
    try {
      parseDetail(await get(l.url), l);
    } catch (e: any) {
      console.error("  detail failed", l.id, e.message);
    }
    await sleep(DELAY_MS);
  }
  try {
    await downloadImage(l);
  } catch {}
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const rawFile = path.join(DATA_DIR, "raw", `kleinanzeigen-${stamp}.json`);
writeJson(rawFile, all);
console.error(`wrote ${all.length} listings to ${rawFile}`);

if (merge) {
  const dbFile = path.join(DATA_DIR, "listings.json");
  const db = readJson<Listing[]>(dbFile, []);
  const known = new Set(db.map((l) => l.id));
  const fresh = all.filter((l) => !known.has(l.id));
  writeJson(dbFile, [...fresh, ...db]);
  console.error(`merged ${fresh.length} new listings into ${dbFile}. Next: npm run transcribe`);
}
