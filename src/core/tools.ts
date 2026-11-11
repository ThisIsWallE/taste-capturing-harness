/**
 * The agent-facing API, defined once and exposed twice:
 *   - as MCP tools (src/mcp/server.ts) for Claude / any MCP client
 *   - as POST /api/tools/:name (src/web/server.ts) for the demo website and the in-browser board
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { allListings, getListing, query } from "./db.ts";
import { DATA_DIR } from "./store.ts";
import { sendMessage } from "./contact.ts";
import { STYLES, COLOR_FAMILIES, MATERIALS, FINISHES, ERAS, LEGS, HANDLES, SIZE_CLASSES, CONDITIONS, VIBES, type Listing } from "./types.ts";
import { vocabulary } from "../taste/features.ts";
import { commitSession, loadProfile, renderMarkdown, saveProfile } from "../taste/profile.ts";
import {
  attributeChips, candidatePool, compactListing, confidence, createSession, latestSignals, loadSession, modelFor,
  moodboard, nextBatch, recommendations, saveSession,
} from "../taste/session.ts";

export const toolEvents = new EventEmitter();
toolEvents.setMaxListeners(50);

export const BOARD_URI = "ui://taste/board.html";

const constraintsShape = z
  .object({
    max_price: z.number().optional().describe("EUR"),
    min_price: z.number().optional(),
    max_width_cm: z.number().optional(),
    max_height_cm: z.number().optional(),
    location: z.string().optional().describe("District or ZIP substring, e.g. 'Schwabing'"),
    exclude_conditions: z.array(z.enum(CONDITIONS)).optional(),
  })
  .optional();

export const ATTRIBUTE_HELP = `Attribute keys have the form group=value. Groups/values: style=${STYLES.join("|")}; color=${COLOR_FAMILIES.join("|")}; material=${MATERIALS.join("|")}; finish=${FINISHES.join("|")}; era=${ERAS.join("|")}; legs=${LEGS.join("|")}; handles=${HANDLES.join("|")}; size=${SIZE_CLASSES.join("|")}; condition=${CONDITIONS.join("|")}; vibe=${VIBES.join("|")}.`;

const featureKeys = z.array(z.string()).optional();

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  /** "app" = only callable from the UI, hidden from the model. */
  visibility?: ("model" | "app")[];
  ui?: boolean;
  handler: (args: any) => Promise<ToolOutput> | ToolOutput;
}
export interface ToolOutput {
  /** What the model reads. Keep compact. */
  text: string;
  /** Machine-readable payload for the UI (and for capable hosts). */
  data?: Record<string, unknown>;
  /** Photos attached as MCP image content (shown by hosts without MCP Apps, and visible to the model). */
  images?: { data: string; mimeType: string }[];
}

/** Read a listing's local photo as base64 image content (remote-only photos are skipped). */
function imageContent(l: Listing): { data: string; mimeType: string } | null {
  const src = l.images.find((i) => !/^https?:/.test(i));
  if (!src) return null;
  try {
    const file = path.join(DATA_DIR, src.replace(/^\//, ""));
    const mimeType = file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".png") ? "image/png" : "image/jpeg";
    if (mimeType === "image/svg+xml") return null; // not accepted as MCP image content by most hosts
    return { data: fs.readFileSync(file).toString("base64"), mimeType };
  } catch {
    return null;
  }
}

function imageFor(l: Listing): string | null {
  const src = l.images[0];
  if (!src) return null;
  if (/^https?:/.test(src)) return src;
  try {
    const file = path.join(DATA_DIR, src.replace(/^\//, ""));
    const buf = fs.readFileSync(file);
    const mime = file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".png") ? "image/png" : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

export function card(l: Listing, withImage = true) {
  return { ...compactListing(l), image: withImage ? imageFor(l) : l.images[0] ?? null, chips: attributeChips(l), palette: l.transcription?.primary_color ?? null };
}

function sessionState(sessionId: string, batchIds: string[] = []) {
  const s = loadSession(sessionId);
  const model = modelFor(s);
  const top = model.topFeatures(6);
  return {
    session_id: s.id,
    query: s.query,
    category: s.category,
    constraints: s.constraints,
    explicit: s.explicit,
    round: s.batches.length,
    reactions: s.feedback.length,
    candidates_total: candidatePool(s).length,
    batch: batchIds,
    signals: Object.fromEntries([...latestSignals(s)].map(([id, e]) => [id, e.signal])),
    taste: { likes: top.likes, dislikes: top.dislikes },
    confidence: confidence(s),
  };
}

const fmtTaste = (st: ReturnType<typeof sessionState>) =>
  `Learned so far — likes: ${st.taste.likes.map((x) => `${x.key} (${x.weight})`).join(", ") || "–"}; dislikes: ${st.taste.dislikes.map((x) => `${x.key} (${x.weight})`).join(", ") || "–"}. Confidence: ${st.confidence.level} (${st.confidence.reason}).`;

export const TOOLS: ToolDef[] = [
  {
    name: "search_listings",
    title: "Search listings",
    description:
      "Search the second-hand marketplace database (Munich: Kommode / chests of drawers, Lampe / lamps, Couchtisch & Beistelltisch / coffee & side tables, Teppich / rugs). " +
      "NOT the first step for a shopping request: when the user says they are looking for / want to buy something, call start_taste_session first so they can react to photos, then get_recommendations. " +
      "Use search_listings only for exact lookups (a specific model, a count, a filter question) or when the user explicitly declines the board. One call replaces scrolling dozens of result pages. Every listing has a structured transcription of its photo. Use `attributes` for exact attribute filters, e.g. {\"style\":\"mid-century\",\"color_family\":\"dark-wood\"}.",
    input: {
      query: z.string().describe("Free text, German or English, e.g. 'Kommode' or 'commode'"),
      constraints: constraintsShape,
      attributes: z.record(z.string()).optional().describe("Exact transcription filters: style, color_family, material, finish, era, legs, handles, size_class, condition, vibe"),
      limit: z.number().int().min(1).max(50).optional(),
    },
    handler: ({ query: q, constraints, attributes, limit }) => {
      const r = query(q, { constraints, attributes, limit: limit ?? 10 });
      return { text: JSON.stringify({ total: r.total, items: r.items.map(compactListing) }, null, 1), data: { total: r.total, items: r.items.map((l) => card(l, false)) } };
    },
  },
  {
    name: "get_listing",
    title: "Get listing",
    description: "Full details of one listing, including the complete photo transcription.",
    input: { listing_id: z.string() },
    handler: ({ listing_id }) => {
      const l = getListing(listing_id);
      if (!l) throw new Error(`No listing ${listing_id}`);
      return { text: JSON.stringify({ ...l, images: l.images }, null, 1), data: { listing: card(l) } };
    },
  },
  {
    name: "start_taste_session",
    title: "Start taste session",
    description:
      "CALL THIS FIRST for any shopping or browsing request (e.g. 'Ich suche eine Kommode', 'find me a dresser under 150 €'), before search_listings. " +
      "Starts an interactive taste-capturing session: shows the user a visual board of diverse product photos to like / love / dislike; the harness learns their taste from those reactions and from the long-term taste profile. " +
      "Translate anything the user already said into constraints and prefer/avoid attribute keys. " + ATTRIBUTE_HELP +
      " After the user has reacted (they will tell you, or you see it in context), call get_recommendations.",
    input: {
      query: z.string().describe("What the user wants, e.g. 'Kommode'"),
      category: z.enum(["kommode", "lampe", "couchtisch", "beistelltisch", "teppich"]).optional().describe("Product category (default kommode); put the German category word in query too, e.g. query 'Lampe'"),
      constraints: constraintsShape,
      prefer: featureKeys.describe("Soft preferences as attribute keys, e.g. ['color=light-wood']"),
      avoid: featureKeys.describe("Things to avoid as attribute keys, e.g. ['finish=glossy']"),
      batch_size: z.number().int().min(4).max(16).optional(),
    },
    ui: true,
    handler: (a) => {
      const s = createSession(a);
      const batch = nextBatch(s, a.batch_size ?? 8);
      saveSession(s);
      const st = sessionState(s.id, batch.map((l) => l.id));
      const board = process.env.TASTE_PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
      return {
        text:
          `Started taste session ${s.id} for "${s.query}" — ${st.candidates_total} matching listings after constraints. ` +
          `Showing ${batch.length} diverse cards on the taste board (round 1). If the board does not render in this client, the user can open ${board}/board?session=${s.id}. ` +
          `Cards: ${batch.map((l) => `${l.id}: ${l.title} (${l.transcription?.style}, ${l.transcription?.color_family})`).join("; ")}. ` +
          `Wait for the user to react, then call get_recommendations (or submit_feedback if they describe reactions in chat).`,
        data: { view: "board", state: st },
      };
    },
  },
  {
    name: "submit_feedback",
    title: "Submit taste feedback",
    description:
      "Record the user's reactions to listings (love / like / dislike / skip), optionally with critique reasons as attribute keys (e.g. a dislike because of ['color=white']). Returns what was learned and, if requested, the next batch of cards chosen by active learning.",
    input: {
      session_id: z.string(),
      feedback: z.array(z.object({ listing_id: z.string(), signal: z.enum(["love", "like", "dislike", "skip"]), reasons: z.array(z.string()).optional() })),
      next_batch: z.boolean().optional().describe("Return a new batch of cards (default true)"),
      batch_size: z.number().int().min(1).max(16).optional(),
    },
    handler: ({ session_id, feedback, next_batch, batch_size }) => {
      const s = loadSession(session_id);
      const at = new Date().toISOString();
      for (const f of feedback) s.feedback.push({ ...f, at });
      const batch = next_batch === false ? [] : nextBatch(s, batch_size ?? 8);
      recommendations(s); // updates top_history for the convergence signal
      saveSession(s);
      const st = sessionState(s.id, batch.map((l) => l.id));
      return { text: `Recorded ${feedback.length} reactions. ${fmtTaste(st)}${batch.length ? ` Next batch: ${batch.map((l) => l.id).join(", ")}.` : ""}`, data: { view: "board", state: st } };
    },
  },
  {
    name: "refine_session",
    title: "Refine session",
    description: "Apply preferences the user stated in words during a session (\"no white\", \"max 90 cm wide\") as constraints and prefer/avoid attribute keys. " + ATTRIBUTE_HELP,
    input: { session_id: z.string(), constraints: constraintsShape, prefer: featureKeys, avoid: featureKeys },
    handler: ({ session_id, constraints, prefer, avoid }) => {
      const s = loadSession(session_id);
      Object.assign(s.constraints, constraints ?? {});
      for (const k of prefer ?? []) s.explicit[k] = 0.6;
      for (const k of avoid ?? []) s.explicit[k] = -1;
      saveSession(s);
      const st = sessionState(s.id);
      return { text: `Updated. ${st.candidates_total} candidates remain. ${fmtTaste(st)}`, data: { view: "board", state: st } };
    },
  },
  {
    name: "get_recommendations",
    title: "Top picks",
    description: "Return the current top-k listings for the session (default 3), each with the reasons it fits the learned taste, plus the moodboard summary and a confidence level. " +
      "ALWAYS call this to present final picks (also right after the user says they are done swiping): it shows the picks as a picture card in the chat and attaches their photos. Then add your short reasoning in text; do not repeat the picks as a plain list without calling this. If confidence is low, suggest another round of swiping.",
    input: { session_id: z.string(), k: z.number().int().min(1).max(10).optional() },
    ui: true,
    handler: ({ session_id, k }) => {
      const s = loadSession(session_id);
      const r = recommendations(s, k ?? 3);
      saveSession(s);
      const mb = moodboard(s);
      const lines = r.items.map((it) => `${it.rank}. ${it.listing.title} — ${compactListing(it.listing).price}, ${it.listing.location} [${it.listing.id}] because: ${it.because.map((b) => b.label).join(", ")}${it.despite.length ? `; trade-off: ${it.despite.map((d) => d.label).join(", ")}` : ""}`);
      return {
        text: `Top ${r.items.length} (confidence ${r.confidence.level}: ${r.confidence.reason}):\n${lines.join("\n")}\nTaste summary: ${mb.summary}`,
        data: { view: "results", state: sessionState(s.id), results: r.items.map((it) => ({ ...it, listing: card(it.listing, false) })), moodboard: mb },
        images: r.items.map((it) => imageContent(it.listing)).filter((x) => x !== null),
      };
    },
  },
  {
    name: "save_taste_profile",
    title: "Save session to taste profile",
    description: "Commit what was learned in a session to the user's long-term taste profile (taste.json + taste.md) so future shopping starts from it. Ask the user before calling.",
    input: { session_id: z.string() },
    handler: ({ session_id }) => {
      const s = loadSession(session_id);
      const r = recommendations(s, 3);
      const p = loadProfile();
      commitSession(p, { id: s.id, category: s.category, query: s.query, swipes: s.feedback.length, picks: r.items.map((i) => ({ id: i.listing.id, title: i.listing.title })) }, modelFor(s, { useProfile: false }).evidence);
      saveProfile(p);
      s.committed = true;
      saveSession(s);
      return { text: "Saved. Current taste.md:\n\n" + renderMarkdown(p) };
    },
  },
  {
    name: "get_taste_profile",
    title: "Get taste profile",
    description: "Read the user's long-term taste profile (taste.md). Read this at the start of any shopping task.",
    input: {},
    handler: () => ({ text: renderMarkdown(loadProfile()), data: { profile: loadProfile() } }),
  },
  {
    name: "update_taste_profile",
    title: "Update taste profile",
    description: "Write durable rules the user stated explicitly (\"I never want glossy furniture\", \"my budget is always < 300 €\") into the long-term profile. " + ATTRIBUTE_HELP,
    input: { prefer: featureKeys, avoid: featureKeys, remove: featureKeys.describe("Rule keys to remove"), constraints: constraintsShape, note: z.string().optional() },
    handler: ({ prefer, avoid, remove, constraints, note }) => {
      const p = loadProfile();
      const rm = new Set(remove ?? []);
      p.rules.prefer = [...new Set([...p.rules.prefer, ...(prefer ?? [])])].filter((k) => !rm.has(k));
      p.rules.avoid = [...new Set([...p.rules.avoid, ...(avoid ?? [])])].filter((k) => !rm.has(k));
      Object.assign(p.constraints, constraints ?? {});
      if (note) p.notes.push(note);
      saveProfile(p);
      return { text: renderMarkdown(p) };
    },
  },
  {
    name: "list_attributes",
    title: "List attributes",
    description: "List every attribute key present in the catalog (the vocabulary for prefer/avoid/critique).",
    input: {},
    handler: () => {
      const v = vocabulary(allListings());
      return { text: v.join(", "), data: { vocabulary: v } };
    },
  },
  {
    name: "contact_seller",
    title: "Contact seller",
    description: "Send a message to the seller of a listing (e.g. to ask whether it is still available or to arrange pickup). Only call this when the user asked you to contact the seller, and use their wording or confirm the text with them.",
    input: {
      listing_id: z.string(),
      message: z.string().describe("The message to the seller, in German or English"),
      name: z.string().optional().describe("Name the message is signed with"),
    },
    handler: ({ listing_id, message, name }) => {
      const m = sendMessage({ listing_id, message, name, via: "mcp" });
      return { text: `Message ${m.id} sent to the seller of ${listing_id}.`, data: { message: m } };
    },
  },
  // ---- app-only tools: used by the board UI, hidden from the model ----
  {
    name: "board_get_state",
    title: "Board state",
    description: "UI helper: session state, cards with images, moodboard.",
    visibility: ["app"],
    input: { session_id: z.string(), batch_ids: z.array(z.string()).optional() },
    handler: ({ session_id, batch_ids }) => {
      const s = loadSession(session_id);
      const ids = batch_ids ?? s.batches.at(-1) ?? [];
      const pinnedIds = moodboard(s).pinned.map((p) => p.id);
      const want = [...new Set([...ids, ...pinnedIds])];
      const cards = Object.fromEntries(want.map((id) => getListing(id)).filter(Boolean).map((l) => [l!.id, card(l!)]));
      return { text: "ok", data: { state: sessionState(s.id, ids), cards, moodboard: moodboard(s) } };
    },
  },
  {
    name: "board_get_cards",
    title: "Cards",
    description: "UI helper: card payloads incl. images.",
    visibility: ["app"],
    input: { ids: z.array(z.string()) },
    handler: ({ ids }) => ({ text: "ok", data: { cards: Object.fromEntries(ids.map((id: string) => getListing(id)).filter(Boolean).map((l: any) => [l.id, card(l)])) } }),
  },
];

export async function runTool(name: string, args: unknown, via: "mcp" | "web") {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new Error(`Unknown tool ${name}`);
  const parsed = z.object(def.input).parse(args ?? {});
  const t0 = performance.now();
  try {
    const out = await def.handler(parsed);
    toolEvents.emit("call", { ts: new Date().toISOString(), via, tool: name, args: parsed, ms: +(performance.now() - t0).toFixed(1), result: out.text.slice(0, 600) });
    return out;
  } catch (e: any) {
    toolEvents.emit("call", { ts: new Date().toISOString(), via, tool: name, args: parsed, ms: +(performance.now() - t0).toFixed(1), error: e.message });
    throw e;
  }
}
