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
import { allListings, getListing, humanSearch } from "../core/db.ts";
import { DATA_DIR, ROOT, readJson, writeJson } from "../core/store.ts";
import fs from "node:fs";
import { TOOLS, runTool, toolEvents } from "../core/tools.ts";
import { loadProfile, renderMarkdown } from "../taste/profile.ts";
import { listSessions } from "../taste/session.ts";
import { createMcpServer, boardHtml } from "../mcp/server.ts";

export function createApp() {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  const recent: unknown[] = [];
  toolEvents.on("call", (e) => {
    recent.push(e);
    if (recent.length > 200) recent.shift();
  });

  app.use("/images", express.static(path.join(DATA_DIR, "images"), { maxAge: "1h" }));
  app.use("/static", express.static(path.join(ROOT, "web")));
  app.get("/", (_req, res) => res.sendFile(path.join(ROOT, "web", "index.html")));
  app.get("/board", (_req, res) => res.type("html").send(boardHtml()));
  app.get("/holdout", (_req, res) => res.sendFile(path.join(ROOT, "web", "holdout.html")));
  app.get("/ui/board.html", (_req, res) => res.type("html").send(boardHtml()));
  app.get("/llms.txt", (_req, res) => res.type("text/plain").send(llmsTxt()));

  // ---- human website API ----
  app.get("/api/search", (req, res) => {
    const t0 = performance.now();
    const r = humanSearch(String(req.query.q ?? ""), Number(req.query.page ?? 1));
    res.json({ ...r, ms: +(performance.now() - t0).toFixed(1) });
  });
  app.get("/api/listing/:id", (req, res) => {
    const l = getListing(req.params.id);
    l ? res.json(l) : res.status(404).json({ error: "not found" });
  });

  // ---- under the hood ----
  app.get("/api/db", (req, res) => {
    const off = Number(req.query.offset ?? 0), lim = Math.min(200, Number(req.query.limit ?? 50));
    const all = allListings();
    res.json({ total: all.length, rows: all.slice(off, off + lim) });
  });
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

function llmsTxt() {
  return [
    "# Kleinanzeigen-for-agents (demo)",
    "",
    "> Second-hand marketplace, agent-first. Don't scrape the HTML pages: use the MCP server.",
    "",
    "## Connect",
    "- MCP (Streamable HTTP): POST /mcp",
    "- Claude Code plugin: /plugin marketplace add ThisIsWallE/taste-capturing-harness",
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
