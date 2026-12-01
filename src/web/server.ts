/**
 * Web server for the demo:
 *   /                 Kleinanzeigen-style marketplace with a Human ⇄ Agent toggle and an "under the hood" drawer
 *   /board?session=   the taste board standalone (fallback for clients that can't render MCP Apps, e.g. a terminal)
 *   /mcp              Streamable-HTTP MCP endpoint (add as a custom connector in Claude via a tunnel)
 *   /api/*            JSON API used by the pages
 *   /llms.txt         agent-facing docs
 */
import express from "express";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { zodToJsonSchema } from "../core/zod-json.ts";
import { allListings, getListing, humanSearch, listingText, tokenize } from "../core/db.ts";
import { DATA_DIR, ROOT, readJson, writeJson } from "../core/store.ts";
import fs from "node:fs";
import { ATTRIBUTE_HELP, TOOLS, runTool, toolEvents } from "../core/tools.ts";
import { WEBMCP_TOOLS } from "./webmcp-tools.ts";
import { followOtherProcesses } from "../core/eventlog.ts";
import { COLOR_FAMILIES, CONDITIONS, ERAS, FINISHES, HANDLES, LEGS, MATERIALS, SIZE_CLASSES, STYLES, VIBES } from "../core/types.ts";
import { listMessages, sellerFor, sendMessage } from "../core/contact.ts";
import * as gt from "../benchmark/groundtruth.ts";
import * as bench from "../benchmark/lab.ts";
import { LIVE_DIR, readLive } from "../benchmark/live.ts";
import { loadProfile, renderMarkdown } from "../taste/profile.ts";
import { listSessions } from "../taste/session.ts";
import { createMcpServer, boardHtml } from "../mcp/server.ts";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));
  app.use((_req, res, next) => { res.set({ "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" }); next(); });

  const recent: unknown[] = [];
  toolEvents.on("call", (e) => {
    recent.push(e);
    if (recent.length > 200) recent.shift();
  });
  // Calls made by other processes (e.g. Claude Desktop's stdio MCP server) arrive through the shared log.
  followOtherProcesses((e) => toolEvents.emit("call", e));

  app.use("/images", express.static(path.join(DATA_DIR, "images"), { maxAge: "1h" }));
  app.use("/static", express.static(path.join(ROOT, "web")));
  // The story slides come first; the last slide hands over to the live shop.
  app.get("/", (req, res) => res.sendFile(path.join(ROOT, "web", req.query.nohood !== undefined ? "index.html" : "slides.html")));
  app.get("/shop", (_req, res) => res.sendFile(path.join(ROOT, "web", "index.html")));
  app.get("/board", (_req, res) => res.type("html").send(boardHtml()));
  app.get("/holdout", (_req, res) => res.sendFile(path.join(ROOT, "web", "holdout.html")));
  app.get("/benchmark", (_req, res) => res.sendFile(path.join(ROOT, "web", "benchmark.html")));
  app.get("/ui/board.html", (_req, res) => res.type("html").send(boardHtml()));
  app.get("/llms.txt", (_req, res) => res.type("text/plain").send(llmsTxt()));
  app.get("/docs.md", (req, res) => res.type("text/markdown").send(docsMarkdown(`${req.protocol}://${req.get("host")}`)));

  // ---- human website API ----
  app.get("/api/search", (req, res) => {
    const t0 = performance.now();
    const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
    const r = humanSearch(String(req.query.q ?? ""), Number(req.query.page ?? 1), 25, { min: num(req.query.min), max: num(req.query.max) });
    // A marketplace page has title, price, text and photos, not the agent-only photo transcription.
    res.json({ ...r, items: r.items.map(({ transcription, not_a_product, ...l }) => l), ms: +(performance.now() - t0).toFixed(1) });
  });
  app.get("/api/listing/:id", (req, res) => {
    const l = getListing(req.params.id);
    // The human website gets what a marketplace shows: no photo transcription.
    l ? res.json({ ...l, transcription: undefined, not_a_product: undefined, seller: sellerFor(l.id) }) : res.status(404).json({ error: "not found" });
  });
  app.post("/api/contact", (req, res) => {
    try {
      const t0 = performance.now();
      const via = req.body?.via === "webmcp" ? "webmcp" : "web";
      const m = sendMessage({ listing_id: String(req.body?.listing_id ?? ""), name: req.body?.name, message: String(req.body?.message ?? ""), via });
      toolEvents.emit("call", { ts: m.at, via: "web", tool: via === "webmcp" ? "webmcp:contact_seller" : "contact form", args: { listing_id: m.listing_id }, ms: +(performance.now() - t0).toFixed(1), result: `message ${m.id}` });
      res.json({ ok: true, id: m.id });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  app.get("/api/messages", (req, res) => res.json(listMessages(req.query.since ? String(req.query.since) : undefined)));

  // ---- under the hood ----
  app.get("/api/db", (req, res) => {
    const off = Number(req.query.offset ?? 0), lim = Math.min(200, Number(req.query.limit ?? 50));
    const cat = String(req.query.category ?? ""), q = String(req.query.q ?? "").trim();
    const tokens = q ? tokenize(q) : [];
    const all = allListings();
    const rows = all.filter((l) => (!cat || l.category === cat) && (!tokens.length || tokens.every((t) => listingText(l).includes(t))));
    const categories: Record<string, { total: number; transcribed: number }> = {};
    for (const l of all) {
      const c = (categories[l.category] ??= { total: 0, transcribed: 0 });
      c.total++;
      if (l.transcription) c.transcribed++;
    }
    res.json({ total: rows.length, all: all.length, categories, rows: rows.slice(off, off + lim) });
  });
  app.get("/api/webmcp-tools", (_req, res) => res.json(WEBMCP_TOOLS));
  app.get("/api/tools", (_req, res) =>
    res.json(TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, visibility: t.visibility ?? ["model", "app"], ui: !!t.ui, inputSchema: zodToJsonSchema(t.input) }))),
  );
  app.post("/api/tools/:name", async (req, res) => {
    try {
      res.json(await runTool(req.params.name, req.body, "web"));
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });
  app.get("/api/events", (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    for (const e of recent.slice(-30)) res.write(`data: ${JSON.stringify(e)}\n\n`);
    const on = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    toolEvents.on("call", on);
    req.on("close", () => toolEvents.off("call", on));
  });
  app.get("/api/profile", (_req, res) => res.type("text/markdown").send(renderMarkdown(loadProfile())));
  app.get("/api/sessions", (_req, res) => res.json(listSessions().slice(0, 20).map((s) => ({ id: s.id, query: s.query, created_at: s.created_at, reactions: s.feedback.length }))));

  // ---- one-shot holdout labelling (eval/holdout.ts) ----
  const hdir = path.join(DATA_DIR, "holdout");
  app.get("/api/holdout", (_req, res) => {
    const set = readJson<{ ids: string[] } | null>(path.join(hdir, "set.json"), null);
    if (!set) return res.json({ error: "No holdout set yet. Run: npm run holdout -- create" });
    const labels = readJson<{ ratings: Record<string, number> } | null>(path.join(hdir, "labels.json"), null);
    res.json({ items: set.ids.map((id) => getListing(id)).filter(Boolean), frozen: !!labels, labels });
  });
  app.post("/api/holdout/labels", (req, res) => {
    const file = path.join(hdir, "labels.json");
    if (fs.existsSync(file)) return res.status(409).json({ error: "Labels are frozen — the test set can only be labelled once." });
    writeJson(file, { saved_at: new Date().toISOString(), ratings: req.body.ratings ?? {} });
    res.json({ ok: true });
  });

  // ---- benchmark lab: ground truth, taste step, results ----
  const wrap = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
    try { res.json(fn(req) ?? { ok: true }); } catch (e: any) { res.status(400).json({ error: e.message }); }
  };
  const setOf = (req: express.Request) => String(req.query.set ?? req.body?.set ?? "kommode");
  // On the hosted demo the ground truth is read-only: it is personal, built locally, and /tmp would lose it anyway.
  const READONLY = process.env.TASTE_READONLY_LAB === "1";
  app.get("/api/lab/config", (_req, res) => res.json({ readonly: READONLY }));
  app.use(["/api/gt", "/api/holdout/labels"], (req, res, next) => (READONLY && req.method !== "GET" ? res.status(403).json({ error: "The ground truth is read-only on the hosted demo. Run the project locally to build your own." }) : next()));
  app.get("/api/gt/sets", wrap(() => gt.overview()));
  app.get("/api/gt", wrap((req) => gt.state(setOf(req))));
  app.get("/api/gt/card/:id", wrap((req) => {
    const l = getListing(String(req.params.id));
    if (!l) throw new Error("not found");
    return { id: l.id, title: l.title, price: l.price_type === "free" ? "Zu verschenken" : l.price_eur == null ? "VB" : `${l.price_eur} €${l.price_type === "VB" ? " VB" : ""}`, location: l.location, description: l.description.slice(0, 400), image: l.images.find((i) => i.startsWith("/")) ?? l.images[0] ?? null, url: l.url };
  }));
  app.post("/api/gt/swipe", wrap((req) => gt.swipe(setOf(req), String(req.body.listing_id), req.body.signal)));
  app.post("/api/gt/compare", wrap((req) => gt.compare(setOf(req), String(req.body.winner), String(req.body.loser))));
  app.post("/api/gt/restore", wrap((req) => gt.restore(setOf(req), String(req.body.listing_id))));
  app.post("/api/gt/reset", wrap((req) => gt.reset(setOf(req))));
  app.post("/api/gt/rate-more", wrap((req) => gt.rateMore(setOf(req), Number(req.body?.n ?? 10))));
  app.post("/api/gt/skip-mode", wrap((req) => {
    const mode = String(req.body?.mode);
    if (!["off", "careful", "fast"].includes(mode)) throw new Error("mode must be off, careful or fast");
    gt.setSkipMode(setOf(req), mode as gt.SkipMode);
  }));
  app.get("/api/benchmark/results", wrap(() => bench.latestResults()));
  app.get("/api/benchmark/live", (_req, res) => res.set("cache-control", "no-store").json(readLive()));
  app.get("/api/benchmark/live/shot/:name", (req, res) => {
    const name = String(req.params.name);
    if (!/^[a-z0-9-]+\.jpg$/i.test(name)) return res.status(400).end();
    const file = path.join(LIVE_DIR, name);
    fs.existsSync(file) ? res.set("cache-control", "no-store").sendFile(file) : res.status(404).end();
  });

  // ---- MCP over Streamable HTTP (stateless: a fresh server per request) ----
  app.post("/mcp", async (req, res) => {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const notAllowed = (_req: express.Request, res: express.Response) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  return app;
}

export const INSTALL_COMMAND = "claude plugin marketplace add ThisIsWallE/taste-capturing-harness && claude plugin install taste-shop@taste-capturing-harness";

/** The documentation page as Markdown (served at /docs.md, rendered by the docs page, copied by "Copy for LLM"). */
export function docsMarkdown(origin: string) {
  const counts: Record<string, number> = {};
  for (const l of allListings()) if (l.transcription) counts[l.category] = (counts[l.category] ?? 0) + 1;
  const tools = TOOLS.filter((t) => !t.visibility || t.visibility.includes("model"));
  const cellType = (v: any) => (v.enum ? v.enum.map((x: string) => `\`${x}\``).join(" · ") : v.type === "array" ? `${v.items?.enum ? "list of keys" : (v.items?.type ?? "object") + "[]"}` : v.type ?? "object");
  const esc = (x: string) => x.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const params = (schema: any) => {
    const rows: string[] = [];
    const walk = (props: Record<string, any>, req: Set<string>, prefix: string) => {
      for (const [k, v] of Object.entries(props)) {
        if (v.type === "object" && v.properties) { walk(v.properties, new Set(v.required ?? []), `${prefix}${k}.`); continue; }
        rows.push(`| \`${prefix}${k}\` | ${esc(cellType(v))} | ${req.has(k) && !prefix ? "yes" : ""} | ${esc(v.description ?? "")} |`);
      }
    };
    walk(schema.properties ?? {}, new Set(schema.required ?? []), "");
    return rows.length ? ["| Parameter | Type | Required | Description |", "|---|---|---|---|", ...rows].join("\n") : "_No parameters._";
  };
  // The long attribute list in some descriptions is for the model; the docs show it once, as a table.
  const desc = (d: string) => d.replace(ATTRIBUTE_HELP, "Attribute keys: see *Attribute vocabulary* below.");
  const vocab: [string, readonly string[]][] = [["style", STYLES], ["color", COLOR_FAMILIES], ["material", MATERIALS], ["finish", FINISHES], ["era", ERAS], ["legs", LEGS], ["handles", HANDLES], ["size", SIZE_CLASSES], ["condition", CONDITIONS], ["vibe", VIBES]];
  const tag = (t: { ui?: boolean; name: string }) => (t.ui ? " · renders UI" : "");
  return [
    "# KleinKram for agents: documentation",
    "",
    "KleinKram is an agent-first second-hand marketplace (Munich). Instead of scrolling result pages, an agent queries one structured database in which every listing photo has been transcribed into attributes by a vision model, and a taste harness learns what *you* like from a few swipes on a visual board.",
    "",
    `Listings with a photo transcription: ${Object.entries(counts).map(([c, n]) => `${c} ${n}`).join(", ")}.`,
    "",
    "## Install",
    "",
    "**Claude Code (plugin):**",
    "",
    "```bash",
    INSTALL_COMMAND,
    "```",
    "",
    `**Claude.ai / Claude Desktop (custom connector):** expose the server with a tunnel (e.g. \`npx cloudflared tunnel --url http://localhost:3000\`) and add \`https://<tunnel>/mcp\` under Settings → Connectors → Add custom connector. Locally, the MCP endpoint is \`${origin}/mcp\` (Streamable HTTP).`,
    "",
    "**Claude Desktop (local, stdio):** run `npm run desktop-config` in the repository and paste the printed `taste-shop` entry into `claude_desktop_config.json`.",
    "",
    "## How a shopping conversation works",
    "",
    "1. `get_taste_profile`: load what is already known about the user.",
    "2. `start_taste_session`: show a swipe board of diverse photos (renders inline as an MCP App).",
    "3. The user reacts with love / like / dislike; the board reports back when they are done.",
    "4. `get_recommendations`: the top 3 with reasons, shown as picture cards.",
    "5. `save_taste_profile`: with the user's OK, remember the taste in `taste.md` for next time.",
    "",
    "## What a listing looks like",
    "",
    "Every listing has the marketplace fields (title, description, price, location, photos) plus a `transcription` of its photo: a one-sentence `summary` and structured attributes (`style`, `color_family`, `primary_color`, `material`, `finish`, `era`, `legs`, `handles`, `drawers`, `width_cm_est`, `height_cm_est`, `size_class`, `condition`, `vibe_tags`, `photo_quality`).",
    "",
    "## MCP tools",
    "",
    `The agent-native interface: the MCP server at \`${origin}/mcp\` (or over stdio via the plugin) works on the structured database directly.`,
    "",
    ...tools.flatMap((t) => [`### \`${t.name}\`${tag(t)}`, "", desc(t.description), "", params(zodToJsonSchema(t.input)), ""]),
    "## WebMCP tools",
    "",
    "The human website registers these on `document.modelContext` ([WebMCP](https://webmachinelearning.github.io/webmcp/)). There is one tool per control a person can use, and nothing else: an agent operates the page like a person, without a cursor, and only sees what the page shows (no photo transcriptions). Tools that belong to another page return an error saying so.",
    "",
    ...WEBMCP_TOOLS.flatMap((t) => [`### \`${t.name}\` · ${t.page === "any" ? "every page" : t.page === "results" ? "result list" : "listing page"}`, "", t.description, "", params(t.inputSchema), ""]),
    "## Attribute vocabulary",
    "",
    "Keys have the form `group=value`, e.g. `style=mid-century` or `color=light-wood`. They are used in `prefer` / `avoid`, critique reasons and taste.md.",
    "",
    "| Group | Values |",
    "|---|---|",
    ...vocab.map(([g, vs]) => `| \`${g}\` | ${vs.map((v) => `\`${v}\``).join(" · ")} |`),
    "",
  ].join("\n");
}

function llmsTxt() {
  return [
    "# Kleinanzeigen-for-agents (demo)",
    "",
    "> Second-hand marketplace, agent-first. Don't scrape the HTML pages: use the MCP server.",
    "",
    "## Connect",
    "- MCP (Streamable HTTP): POST /mcp",
    "- Claude Code plugin: " + INSTALL_COMMAND,
    "- Full docs as Markdown: GET /docs.md",
    "",
    "## Tools",
    ...TOOLS.filter((t) => !t.visibility || t.visibility.includes("model")).map((t) => `- ${t.name}: ${t.description.split(/\.\s(?=[A-Z])/)[0].replace(/\.$/, "")}.`),
    "",
    "## Data",
    `- ${allListings().length} listings; each has a structured photo transcription (style, color, material, finish, era, legs, handles, size, condition, vibe).`,
  ].join("\n");
}

export function startWebServer(opts: { quietIfBusy?: boolean } = {}) {
  const port = Number(process.env.PORT ?? 3000);
  const srv = createApp().listen(port, () => console.error(`taste-shop web: http://localhost:${port}  (MCP: http://localhost:${port}/mcp)`));
  srv.on("error", (e: any) => {
    if (e.code === "EADDRINUSE" && opts.quietIfBusy) console.error(`port ${port} busy — assuming the web server already runs there`);
    else throw e;
  });
  return srv;
}

if (import.meta.url === `file://${process.argv[1]}`) startWebServer();
