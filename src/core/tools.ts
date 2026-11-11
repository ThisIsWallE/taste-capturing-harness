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
import { sellerFor, sendMessage } from "./contact.ts";
import { logEvent } from "./eventlog.ts";
import { STYLES, COLOR_FAMILIES, MATERIALS, FINISHES, ERAS, LEGS, HANDLES, SIZE_CLASSES, CONDITIONS, VIBES, type Listing } from "./types.ts";
import { vocabulary } from "../taste/features.ts";
import { commitSession, loadProfile, renderMarkdown, saveProfile } from "../taste/profile.ts";
import {
  attributeChips, candidatePool, compactListing, confidence, createSession, latestSignals, loadSession, modelFor,
  moodboard, nextBatch, rankedList, recommendations, saveSession,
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

/** The seller's own text, cleaned up for display (whitespace collapsed, capped). */
export function sellerText(l: Listing, max = 600): string {
  const t = (l.description ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max).replace(/\s\S*$/, "") + "…" : t;
}

export function card(l: Listing, withImage = true) {
  return {
    ...compactListing(l),
    image: withImage ? imageFor(l) : l.images[0] ?? null,
    description: sellerText(l) || l.transcription?.summary || "",
    seller: sellerFor(l.id).name,
    chips: attributeChips(l),
    palette: l.transcription?.primary_color ?? null,
  };
}

const mustListing = (id: string) => {
  const l = getListing(id);
  if (!l) throw new Error(`No listing ${id}`);
  return l;
};
const priceOf = (l: Listing) => compactListing(l).price;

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
    selected: s.selected ?? [],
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
      "Renders the results loop in the chat: the best match first, the user browses one listing at a time and taps Select on the ones they want. " +
      "Call this when the user wants to see matches outside the board, or to bring the results back. Then add a short, convincing reason for the #1 pick in text. If confidence is low, suggest another round of swiping. " +
      "To compare a few listings side by side use show_top_picks; to make the case for one listing use show_listing.",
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
    name: "show_listing",
    title: "Show listing",
    description:
      "Show ONE listing as a large picture card in the chat: photo, title, price, location, seller and the seller's own description, plus your pitch, with Select and Message-seller buttons. " +
      "Use it proactively whenever a single piece is the topic: the user asks about a listing, hesitates between options, or you want to make the case for a pick. " +
      "Write `pitch` as 1–3 honest, specific sentences that connect what is visible in the photo to the user's taste (from the session or taste profile), and name a real trade-off if there is one. " +
      "The result also gives you the full listing text and the photo, so you can answer follow-up questions.",
    input: {
      listing_id: z.string(),
      pitch: z.string().optional().describe("Your short, persuasive but honest case for this piece, in the user's language"),
      session_id: z.string().optional().describe("Taste session, so Select is remembered and the match reasons are shown"),
    },
    ui: true,
    handler: ({ listing_id, pitch, session_id }) => {
      const l = mustListing(listing_id);
      let because: { key: string; label: string }[] = [];
      let despite: { key: string; label: string }[] = [];
      if (session_id) {
        const ex = modelFor(loadSession(session_id)).explain(l);
        because = ex.because; despite = ex.despite;
      }
      const img = imageContent(l);
      return {
        text:
          `Showing ${l.id} as a card${pitch ? " with your pitch" : ""}. ${l.title} — ${priceOf(l)}, ${l.location}. Seller: ${sellerFor(l.id).name}.\n` +
          `Photo transcription: ${l.transcription?.summary ?? "–"} (${l.transcription ? `${l.transcription.style}, ${l.transcription.color_family}, ${l.transcription.material}, ${l.transcription.finish}, ~${l.transcription.width_cm_est}×${l.transcription.height_cm_est} cm, condition ${l.transcription.condition}` : "no transcription"}).\n` +
          `Seller's description: ${sellerText(l, 1500) || "–"}` +
          (because.length ? `\nFits the session taste because: ${because.map((b) => b.label).join(", ")}${despite.length ? `; trade-off: ${despite.map((d) => d.label).join(", ")}` : ""}.` : ""),
        data: { view: "listing", session_id: session_id ?? null, listing: card(l, false), pitch: pitch ?? null, because, despite, seller: sellerFor(l.id) },
        images: img ? [img] : [],
      };
    },
  },
  {
    name: "show_top_picks",
    title: "Show top picks side by side",
    description:
      "Show up to 3 listings side by side in the chat, each with photo, price, a one-line reason and a Select button, so the user can compare and choose. " +
      "Without listing_ids it shows the session's current top 3. Pass `notes` (listing_id → one short sentence) to say why each one is in the running. Use it when the user wants a shortlist or is torn between options.",
    input: {
      session_id: z.string().optional(),
      listing_ids: z.array(z.string()).max(3).optional().describe("1–3 listings; default: the session's top 3"),
      notes: z.record(z.string()).optional().describe("Per listing_id: one short sentence why it is a contender"),
      title: z.string().optional().describe("Heading, e.g. 'Meine Top 3 für dich'"),
    },
    ui: true,
    handler: ({ session_id, listing_ids, notes, title }) => {
      if (!session_id && !listing_ids?.length) throw new Error("Pass session_id or listing_ids");
      const s = session_id ? loadSession(session_id) : null;
      const model = s ? modelFor(s) : null;
      let ls: Listing[];
      if (listing_ids?.length) ls = listing_ids.map(mustListing);
      else {
        const r = recommendations(s!, 3);
        saveSession(s!);
        ls = r.items.map((i) => i.listing);
      }
      const picks = ls.map((l, i) => ({ rank: i + 1, listing: card(l, false), note: notes?.[l.id] ?? null, ...(model ? model.explain(l, 2) : { because: [], despite: [] }) }));
      return {
        text: `Showing ${picks.length} picks side by side:\n${picks.map((p) => `${p.rank}. ${p.listing.title} — ${p.listing.price}, ${p.listing.location} [${p.listing.id}]${p.because.length ? ` fits: ${p.because.map((b) => b.label).join(", ")}` : ""}${p.despite.length ? `; trade-off: ${p.despite.map((d) => d.label).join(", ")}` : ""}`).join("\n")}\nThe user can tap Select on one; you will get a message.`,
        data: { view: "top3", session_id: session_id ?? null, title: title ?? null, picks },
        images: ls.map(imageContent).filter((x) => x !== null),
      };
    },
  },
  {
    name: "visualize_selection",
    title: "Visualize selection",
    description:
      "Show the user's selected pieces together as one mood picture in the chat: the items float around a blend of their colours and shapes, with a caption. " +
      "Offer this after the user has selected items (\"Shall I visualize them together or write to the sellers?\").",
    input: {
      listing_ids: z.array(z.string()).min(1).max(8),
      session_id: z.string().optional(),
      caption: z.string().optional().describe("One or two sentences on how the pieces work together"),
    },
    ui: true,
    handler: ({ listing_ids, session_id, caption }) => {
      const ls: Listing[] = listing_ids.map(mustListing);
      const palette = [...new Set(ls.map((l) => l.transcription?.primary_color).filter(Boolean) as string[])];
      return {
        text: `Showing ${ls.length} selected pieces together: ${ls.map((l) => `${l.title} (${priceOf(l)})`).join("; ")}. Total ${ls.reduce((a, l) => a + (l.price_eur ?? 0), 0)} €.`,
        data: { view: "visualize", session_id: session_id ?? null, caption: caption ?? null, items: ls.map((l) => card(l, false)), palette },
      };
    },
  },
  {
    name: "draft_seller_message",
    title: "Draft message to seller",
    description:
      "Open an email-style composer in the chat with your pre-written message to the seller of each listing. The user can edit the text, ask you for changes, and sends it themselves with the send button. " +
      "Use this instead of contact_seller whenever the user wants to write to a seller: nothing is sent until the user presses send. " +
      "Write short, friendly messages in German (unless the user prefers otherwise): ask whether it is still available, propose a pickup time, mention a price only if the user wants to negotiate.",
    input: {
      drafts: z.array(z.object({ listing_id: z.string(), message: z.string(), subject: z.string().optional() })).min(1).max(5),
      name: z.string().optional().describe("Name the messages are signed with"),
    },
    ui: true,
    handler: ({ drafts, name }) => {
      const items = drafts.map((d: { listing_id: string; message: string; subject?: string }) => {
        const l = mustListing(d.listing_id);
        return { listing: card(l, false), seller: sellerFor(l.id), subject: d.subject ?? `Anfrage: ${l.title}`, message: d.message };
      });
      return {
        text: `Opened ${items.length} draft${items.length > 1 ? "s" : ""} for ${items.map((i: { seller: { name: string } }) => i.seller.name).join(", ")}. Nothing is sent until the user presses send; you will be told when a message goes out. If the user asks for changes, call draft_seller_message again with the revised text.`,
        data: { view: "compose", name: name ?? null, drafts: items },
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
    description: "Send a message to the seller of a listing immediately. Prefer draft_seller_message, which lets the user review, edit and send it themselves. Only call this directly when the user explicitly told you to send a specific text without review.",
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
  {
    name: "board_get_ranked",
    title: "Ranked results",
    description: "UI helper: the ranked list behind the results loop (no images).",
    visibility: ["app"],
    input: { session_id: z.string(), n: z.number().int().min(1).max(60).optional() },
    handler: ({ session_id, n }) => {
      const s = loadSession(session_id);
      const r = recommendations(s, 3); // records the top 3 for the convergence signal
      saveSession(s);
      const items = rankedList(s, n ?? 30).map((it) => ({ ...it, listing: card(it.listing, false) }));
      return { text: "ok", data: { state: sessionState(s.id), items, moodboard: moodboard(s), confidence: r.confidence } };
    },
  },
  {
    name: "board_select",
    title: "Select listing",
    description: "UI helper: add or remove a listing from the session's selection.",
    visibility: ["app"],
    input: { session_id: z.string(), listing_id: z.string(), selected: z.boolean() },
    handler: ({ session_id, listing_id, selected }) => {
      const s = loadSession(session_id);
      const set = new Set(s.selected ?? []);
      selected ? set.add(listing_id) : set.delete(listing_id);
      s.selected = [...set];
      saveSession(s);
      return { text: "ok", data: { selected: s.selected } };
    },
  },
];

/** Emit to this process's listeners and append to the shared log, so the web server sees calls from other processes too. */
function record(e: Record<string, unknown>) {
  toolEvents.emit("call", e);
  logEvent(e);
}

export async function runTool(name: string, args: unknown, via: "mcp" | "web") {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new Error(`Unknown tool ${name}`);
  const parsed = z.object(def.input).parse(args ?? {});
  const t0 = performance.now();
  try {
    const out = await def.handler(parsed);
    record({ ts: new Date().toISOString(), via, tool: name, args: parsed, ms: +(performance.now() - t0).toFixed(1), result: out.text.slice(0, 600) });
    return out;
  } catch (e: any) {
    record({ ts: new Date().toISOString(), via, tool: name, args: parsed, ms: +(performance.now() - t0).toFixed(1), error: e.message });
    throw e;
  }
}
