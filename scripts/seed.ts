/**
 * Generates a synthetic, Kleinanzeigen-like dataset of "Kommoden in München"
 * (because the real site cannot be scraped from every environment).
 *
 *   npm run seed            -> data/listings.json + data/images/*.svg
 *   npm run seed -- 500     -> 500 listings
 *
 * Every listing gets a transcription (the structured "what is in the photo")
 * and an SVG photo rendered from that transcription. Replace/extend with real
 * data via scripts/scrape-kleinanzeigen.ts + scripts/transcribe.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderKommodeSvg } from "./svg.ts";
import type { Listing, Transcription, Style, Vibe } from "../src/core/types.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.TASTE_DATA_DIR ?? path.join(ROOT, "data");
const N = Number(process.argv[2] ?? 320);

let s = 42;
const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
const wpick = <T extends string>(m: Partial<Record<T, number>>): T => {
  const entries = Object.entries(m) as [T, number][];
  const tot = entries.reduce((a, [, w]) => a + w, 0);
  let x = rand() * tot;
  for (const [k, w] of entries) if ((x -= w) <= 0) return k;
  return entries[0][0];
};
const between = (a: number, b: number) => Math.round(a + rand() * (b - a));

interface Archetype {
  style: Style;
  weight: number;
  colors: Record<string, [string, Transcription["color_family"]]>;
  material: Partial<Record<Transcription["material"], number>>;
  finish: Partial<Record<Transcription["finish"], number>>;
  era: Partial<Record<Transcription["era"], number>>;
  legs: Partial<Record<Transcription["legs"], number>>;
  handles: Partial<Record<Transcription["handles"], number>>;
  vibes: Vibe[];
  price: [number, number];
  titles: string[];
  words: string[];
}

const A: Archetype[] = [
  {
    style: "mid-century", weight: 14,
    colors: { teak: ["#a0643a", "dark-wood"], nussbaum: ["#6e4a32", "dark-wood"], eiche: ["#b98e5e", "light-wood"] },
    material: { veneer: 3, "solid-wood": 2 }, finish: { oiled: 3, matte: 1 }, era: { "1950s-60s": 4, "1970s-80s": 1, contemporary: 1 },
    legs: { tapered: 6, plinth: 1 }, handles: { "cut-out": 3, knobs: 2, "bar-pulls": 1 },
    vibes: ["retro", "warm", "elegant", "statement"], price: [180, 950],
    titles: ["Mid Century Kommode {c}", "Vintage Sideboard Kommode 60er", "Dänische Kommode {c}", "Retro Kommode {c} 70er", "Midcentury Lowboard / Kommode"],
    words: ["Originalzustand aus Omas Haushalt", "dänisches Design", "typische Gebrauchsspuren", "sehr schöne Maserung", "Schubladen laufen leicht"],
  },
  {
    style: "scandinavian", weight: 14,
    colors: { birke: ["#d9bf98", "light-wood"], weiss: ["#f4f2ee", "white"], salbei: ["#b7c4ae", "pastel"], eiche: ["#c9a679", "light-wood"] },
    material: { "solid-wood": 2, veneer: 2, lacquer: 1 }, finish: { matte: 3, oiled: 2 }, era: { contemporary: 5 },
    legs: { tapered: 4, plinth: 2 }, handles: { knobs: 3, "leather-tabs": 2, "cut-out": 2 },
    vibes: ["minimal", "cozy", "warm", "practical"], price: [80, 450],
    titles: ["Skandinavische Kommode {c}", "Kommode hell im Scandi-Look", "Schöne Holzkommode skandinavisch", "Kommode {c} mit Ledergriffen"],
    words: ["hell und freundlich", "passt in jedes Schlafzimmer", "Nichtraucherhaushalt", "kaum benutzt"],
  },
  {
    style: "industrial", weight: 9,
    colors: { altholz: ["#7b5b3e", "dark-wood"], schwarz: ["#2f2f2f", "black"], anthrazit: ["#4b4f54", "grey"] },
    material: { metal: 3, "solid-wood": 2, veneer: 1 }, finish: { matte: 3, distressed: 1 }, era: { contemporary: 5 },
    legs: { "metal-frame": 4, hairpin: 2 }, handles: { "bar-pulls": 4, "cut-out": 1 },
    vibes: ["raw", "statement", "practical"], price: [90, 600],
    titles: ["Industrial Kommode Metall Holz", "Loft Kommode {c}", "Kommode Industrial Style {c}", "Metallkommode Werkstatt-Look"],
    words: ["Loft-Charakter", "Metallrahmen sehr stabil", "Mangoholz massiv", "rustikaler Look"],
  },
  {
    style: "antique-baroque", weight: 9,
    colors: { kirsch: ["#7a3b26", "dark-wood"], mahagoni: ["#5a2a1d", "dark-wood"], creme: ["#efe4cc", "white"] },
    material: { "solid-wood": 5 }, finish: { oiled: 2, glossy: 1, distressed: 1 }, era: { antique: 6 },
    legs: { carved: 5, plinth: 1 }, handles: { "ornate-brass": 5, knobs: 1 },
    vibes: ["elegant", "romantic", "statement"], price: [150, 1400],
    titles: ["Antike Kommode Biedermeier", "Barock Kommode mit Messinggriffen", "Gründerzeit Kommode {c}", "Stilmöbel Kommode Louis XV"],
    words: ["um 1900", "Erbstück", "geschwungene Füße", "Messingbeschläge original", "muss abgeholt werden, sehr schwer"],
  },
  {
    style: "shabby-chic", weight: 8,
    colors: { weiss: ["#f1ede4", "white"], mint: ["#bfd8c9", "pastel"], rosa: ["#e8c9c6", "pastel"], hellblau: ["#c4d6e3", "pastel"] },
    material: { "solid-wood": 3, veneer: 1 }, finish: { painted: 3, distressed: 3 }, era: { antique: 2, contemporary: 2, "1970s-80s": 1 },
    legs: { carved: 2, tapered: 1, plinth: 2 }, handles: { knobs: 3, "ornate-brass": 2 },
    vibes: ["romantic", "cozy", "playful"], price: [60, 350],
    titles: ["Shabby Chic Kommode {c}", "Landhaus Kommode Vintage {c}", "Upcycling Kommode Pastell", "Kommode Landhausstil {c}"],
    words: ["mit Kreidefarbe gestrichen", "liebevoll aufgearbeitet", "Used-Look gewollt", "Landhausstil"],
  },
  {
    style: "modern-minimal", weight: 12,
    colors: { weiss: ["#fafafa", "white"], schwarz: ["#222222", "black"], grau: ["#9aa0a6", "grey"], taupe: ["#a89a8c", "grey"], salbei: ["#a6b59f", "pastel"] },
    material: { lacquer: 3, veneer: 2, "particle-board": 1 }, finish: { matte: 3, glossy: 2 }, era: { contemporary: 6 },
    legs: { plinth: 3, none: 2, "metal-frame": 1 }, handles: { "push-to-open": 4, "bar-pulls": 1 },
    vibes: ["minimal", "elegant", "practical"], price: [120, 800],
    titles: ["Design Kommode grifflos", "Moderne Kommode Hochglanz", "Minimalistische Kommode matt", "Kommode Push-to-open"],
    words: ["Neupreis über 900€", "grifflos mit Push-to-open", "wie neu", "Designerstück"],
  },
  {
    style: "art-deco", weight: 5,
    colors: { nussbaum: ["#5e3b26", "dark-wood"], schwarz: ["#1f1f1f", "black"], gruen: ["#2f5d50", "bold-color"] },
    material: { veneer: 3, lacquer: 1 }, finish: { glossy: 3, oiled: 1 }, era: { antique: 3, "1970s-80s": 1 },
    legs: { plinth: 3, carved: 1 }, handles: { "ornate-brass": 2, "bar-pulls": 2 },
    vibes: ["elegant", "statement", "retro"], price: [250, 1600],
    titles: ["Art Deco Kommode {c}", "Kommode Art Deco 30er Jahre", "Art Deco Wurzelholz Kommode"],
    words: ["abgerundete Ecken", "Wurzelholzfurnier", "selten so gut erhalten"],
  },
  {
    style: "bauhaus", weight: 4,
    colors: { schwarz: ["#262626", "black"], weiss: ["#f2f2f0", "white"], rot: ["#b8352d", "bold-color"], gelb: ["#e0b33b", "bold-color"] },
    material: { lacquer: 2, metal: 2, veneer: 1 }, finish: { matte: 2, glossy: 1 }, era: { contemporary: 2, "1970s-80s": 2 },
    legs: { "metal-frame": 3, plinth: 1 }, handles: { "cut-out": 2, "bar-pulls": 2, "push-to-open": 1 },
    vibes: ["minimal", "statement", "playful"], price: [150, 900],
    titles: ["Bauhaus Kommode Stahlrohr", "Kommode im Bauhaus-Stil", "USM-artige Kommode Metall"],
    words: ["klare Formen", "Stahlrohr verchromt", "Designklassiker-Look"],
  },
  {
    style: "basic-flatpack", weight: 18,
    colors: { weiss: ["#f5f5f3", "white"], birke: ["#dcc6a2", "light-wood"], schwarzbraun: ["#3b2f2a", "dark-wood"], grau: ["#b4b4b4", "grey"] },
    material: { "particle-board": 6 }, finish: { matte: 4, glossy: 1 }, era: { contemporary: 6 },
    legs: { plinth: 3, none: 2, tapered: 1 }, handles: { knobs: 3, "bar-pulls": 2, "cut-out": 1 },
    vibes: ["practical", "minimal"], price: [0, 90],
    titles: ["Kommode {c} 4 Schubladen", "Kommode zu verschenken", "Malm-ähnliche Kommode", "Kommode mit 3 Schubladen", "Schubladenkommode günstig", "Kommode Schlafzimmer"],
    words: ["Selbstabholung", "kleine Kratzer", "zerlegt oder aufgebaut", "muss bis Monatsende weg", "Umzugsbedingt abzugeben"],
  },
  {
    style: "boho-rattan", weight: 7,
    colors: { natur: ["#d8b98a", "light-wood"], weiss: ["#f3efe6", "white"], honig: ["#c7954f", "light-wood"] },
    material: { rattan: 4, "solid-wood": 1 }, finish: { matte: 3, oiled: 1 }, era: { contemporary: 4, "1970s-80s": 2 },
    legs: { tapered: 4, plinth: 1 }, handles: { knobs: 3, "leather-tabs": 2 },
    vibes: ["cozy", "warm", "playful"], price: [90, 500],
    titles: ["Rattan Kommode Boho", "Kommode mit Wiener Geflecht", "Boho Kommode Natur", "Kommode Rattan Front"],
    words: ["Wiener Geflecht", "Boho-Stil", "luftig und leicht", "Mangoholz mit Rattan"],
  },
];

const DISTRICTS = ["Schwabing", "Maxvorstadt", "Haidhausen", "Sendling", "Giesing", "Pasing", "Bogenhausen", "Neuhausen", "Au", "Laim", "Moosach", "Milbertshofen", "Trudering", "Ramersdorf", "Westend", "Isarvorstadt", "Glockenbachviertel", "Freimann", "Obergiesing", "Nymphenburg"];
const ZIPS = ["80331", "80469", "80799", "80801", "81667", "81371", "81539", "81241", "81925", "80634", "81541", "80687", "80992", "80807", "81827", "81549", "80339", "80469", "80939", "80638"];

const SIZE = {
  small: { w: [40, 70], h: [50, 80], drawers: [2, 4] },
  medium: { w: [70, 110], h: [70, 100], drawers: [3, 6] },
  large: { w: [110, 180], h: [75, 120], drawers: [4, 9] },
} as const;

function makeListing(i: number): Listing {
  const total = A.reduce((a, x) => a + x.weight, 0);
  let x = rand() * total;
  const a = A.find((ar) => (x -= ar.weight) <= 0) ?? A[0];
  const [colorName, [hex, family]] = pick(Object.entries(a.colors));
  const size = wpick<keyof typeof SIZE>(a.style === "basic-flatpack" ? { small: 2, medium: 3, large: 1 } : { small: 1, medium: 3, large: 2 });
  const sz = SIZE[size];
  const width = between(sz.w[0], sz.w[1]);
  const height = between(sz.h[0], sz.h[1]);
  const drawers = between(sz.drawers[0], sz.drawers[1]);
  const condition = wpick<Transcription["condition"]>({ "like-new": 2, good: 4, used: 3, "needs-work": 1 });
  const vibes = Array.from(new Set([pick(a.vibes), pick(a.vibes)])) as Vibe[];
  const t: Transcription = {
    summary: "",
    style: a.style,
    primary_color: hex,
    color_family: family,
    material: wpick(a.material),
    finish: wpick(a.finish),
    era: wpick(a.era),
    legs: wpick(a.legs),
    handles: wpick(a.handles),
    drawers,
    width_cm_est: width,
    height_cm_est: height,
    size_class: size,
    condition,
    vibe_tags: vibes,
    photo_quality: wpick({ good: 3, ok: 4, poor: 1 }),
  };
  t.summary = `${size === "small" ? "Small" : size === "large" ? "Large" : "Medium-sized"} ${t.style.replace("-", " ")} chest of drawers in ${colorName} (${t.color_family}), ${t.material.replace("-", " ")}, ${t.finish} finish, ${drawers} drawers, ${t.handles.replace("-", " ")} handles on ${t.legs === "none" ? "no visible legs" : t.legs + " legs"}; condition looks ${condition}.`;

  const rawPrice = a.price[0] + Math.pow(rand(), 1.6) * (a.price[1] - a.price[0]);
  const conditionFactor = { "like-new": 1.15, good: 1, used: 0.8, "needs-work": 0.45 }[condition];
  let price = Math.round((rawPrice * conditionFactor) / 5) * 5;
  const priceType = price <= 5 ? "free" : rand() < 0.45 ? "VB" : "fixed";
  if (priceType === "free") price = 0;
  const titleExtra = rand() < 0.4 ? ` ${colorName[0].toUpperCase()}${colorName.slice(1)}` : rand() < 0.3 ? ` ${width}cm` : "";
  const cap = colorName[0].toUpperCase() + colorName.slice(1);
  const base = pick(a.titles);
  const title = base.includes("{c}") ? base.replace("{c}", cap) + (titleExtra.trim() === cap ? "" : titleExtra.replace(cap, "")) : base + titleExtra;
  const d = DISTRICTS[i % DISTRICTS.length];
  const desc = [
    `Verkaufe ${rand() < 0.5 ? "unsere" : "meine"} ${title.toLowerCase().includes("kommode") ? "Kommode" : "Kommode"} (${a.style === "basic-flatpack" ? "einfach" : a.style}).`,
    `Maße ca. B ${width} x H ${height} x T ${between(35, 50)} cm, ${drawers} Schubladen.`,
    pick(a.words) + ".",
    { "like-new": "Zustand wie neu.", good: "Guter Zustand.", used: "Gebrauchter Zustand mit Spuren.", "needs-work": "Bastlerstück, muss aufgearbeitet werden." }[condition],
    rand() < 0.5 ? "Nur Abholung in " + d + "." : "Privatverkauf, keine Garantie oder Rücknahme.",
  ].join(" ");
  const id = `syn-${String(i + 1).padStart(4, "0")}`;
  const daysAgo = Math.floor(Math.pow(rand(), 2) * 60);
  return {
    id,
    source: "synthetic",
    url: `/listing/${id}`,
    title,
    description: desc,
    price_eur: price,
    price_type: priceType,
    location: `${ZIPS[i % ZIPS.length]} München - ${d}`,
    posted_at: new Date(Date.UTC(2026, 10, 10) - daysAgo * 86400000).toISOString().slice(0, 10),
    category: "kommode",
    images: [`/images/${id}.svg`],
    transcription: t,
  };
}

/** Noise that a keyword search for "kommode" also returns on real marketplaces. */
function noiseListing(i: number): Listing {
  const kinds = [
    { title: "Suche Kommode für Kinderzimmer", desc: "Suche eine günstige Kommode, gerne weiß. Biete bis 30€.", price: null },
    { title: "Wickelkommode mit Aufsatz", desc: "Wickelkommode, Aufsatz abnehmbar, danach normale Kommode.", price: 60 },
    { title: "Kommodenaufsatz / Spiegel", desc: "Nur der Spiegelaufsatz, Kommode nicht dabei.", price: 15 },
    { title: "Griffe für Kommode 12 Stück", desc: "Messinggriffe, neu, passend für Kommoden und Schränke.", price: 10 },
    { title: "Nachttisch / Mini-Kommode", desc: "Kleiner Nachttisch mit 2 Schubladen.", price: 20 },
  ];
  const k = kinds[i % kinds.length];
  const id = `noise-${String(i + 1).padStart(3, "0")}`;
  return {
    id, source: "synthetic", url: `/listing/${id}`, title: k.title, description: k.desc,
    price_eur: k.price, price_type: k.price === null ? "VB" : "fixed",
    location: `${ZIPS[i % ZIPS.length]} München - ${DISTRICTS[(i * 7) % DISTRICTS.length]}`,
    posted_at: new Date(Date.UTC(2026, 10, 10) - (i % 20) * 86400000).toISOString().slice(0, 10),
    category: "kommode", images: [], transcription: null,
  };
}

fs.mkdirSync(path.join(OUT, "images"), { recursive: true });
const listings: Listing[] = [];
for (let i = 0; i < N; i++) {
  const l = makeListing(i);
  fs.writeFileSync(path.join(OUT, "images", `${l.id}.svg`), renderKommodeSvg(l.transcription!, i * 7919 + 13));
  listings.push(l);
}
for (let i = 0; i < Math.round(N / 16); i++) listings.push(noiseListing(i));
listings.sort((a, b) => b.posted_at.localeCompare(a.posted_at));
fs.writeFileSync(path.join(OUT, "listings.json"), JSON.stringify(listings, null, 1));
console.log(`Wrote ${listings.length} listings to ${path.join(OUT, "listings.json")}`);
