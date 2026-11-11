import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TASTE_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "taste-test-"));
const { allListings, query, tokenize } = await import("../src/core/db.ts");
const { TasteModel, rankTop } = await import("../src/taste/model.ts");
const { emptyProfile, renderMarkdown, parseEditable, commitSession, priorFor } = await import("../src/taste/profile.ts");
const { runTool } = await import("../src/core/tools.ts");
const { createMcpServer } = await import("../src/mcp/server.ts");

const byId = (id: string) => allListings().find((l) => l.id === id);
const pool = () => query("Kommode").items;

test("search understands English and German", () => {
  assert.deepEqual(tokenize("commode"), ["kommode"]);
  assert.ok(query("commode").total > 100);
  assert.ok(query("Kommode", { constraints: { max_price: 50 } }).items.every((l) => (l.price_eur ?? 0) <= 50));
});

test("likes on one style move that style to the top", () => {
  const mc = pool().filter((l) => l.transcription!.style === "mid-century").slice(0, 4);
  const other = pool().filter((l) => l.transcription!.style === "basic-flatpack").slice(0, 4);
  const m = new TasteModel({
    feedback: [...mc.map((l) => ({ listing_id: l.id, signal: "like" as const, at: "" })), ...other.map((l) => ({ listing_id: l.id, signal: "dislike" as const, at: "" }))],
    explicit: {}, prior: {}, lookup: byId,
  });
  assert.ok(m.weight("style=mid-century") > 0.5);
  assert.ok(m.weight("style=basic-flatpack") < 0);
  const top = rankTop(m, pool(), 3);
  assert.ok(top.filter((l) => l.transcription!.style === "mid-century").length >= 2);
});

test("critique reasons are targeted", () => {
  const l = pool().find((x) => x.transcription!.color_family === "white")!;
  const m = new TasteModel({ feedback: [{ listing_id: l.id, signal: "dislike", reasons: ["color=white"], at: "" }], explicit: {}, prior: {}, lookup: byId });
  assert.ok(m.weight("color=white") < -0.4);
  assert.ok(Math.abs(m.weight(`style=${l.transcription!.style}`)) < 0.1);
});

test("taste.md hard rules round-trip", () => {
  const p = emptyProfile();
  p.rules.avoid.push("finish=glossy");
  p.constraints.max_price = 300;
  commitSession(p, { id: "x", category: "kommode", query: "Kommode", swipes: 8, picks: [] }, { "style=mid-century": { pos: 4, neg: 0 } });
  const md = renderMarkdown(p);
  assert.match(md, /- avoid: finish=glossy/);
  const parsed = parseEditable(md.replace(/^- avoid: finish=glossy$/m, "- avoid: finish=glossy\n- prefer: color=light-wood"), p);
  assert.deepEqual(parsed.rules.prefer, ["color=light-wood"]);
  assert.equal(parsed.constraints.max_price, 300);
  const pr = priorFor(p, "kommode");
  assert.ok(pr.prior["style=mid-century"] > 0.5);
  assert.equal(pr.explicit["finish=glossy"], -1);
});

test("full tool flow: start → feedback → top 3", async () => {
  const s = await runTool("start_taste_session", { query: "Kommode", avoid: ["finish=glossy"] }, "web");
  const st = s.data!.state as any;
  assert.equal(st.batch.length, 8);
  const fb = st.batch.map((id: string) => ({ listing_id: id, signal: byId(id)!.transcription!.legs === "tapered" ? "like" : "dislike" }));
  const f = await runTool("submit_feedback", { session_id: st.session_id, feedback: fb }, "web");
  assert.equal((f.data!.state as any).batch.length, 8);
  const r = await runTool("get_recommendations", { session_id: st.session_id }, "web");
  const results = (r.data as any).results;
  assert.equal(results.length, 3);
  assert.ok(results.every((x: any) => byId(x.listing.id)!.transcription!.finish !== "glossy"));
});

test("MCP server registers UI resource and app-only tools", async () => {
  const server = createMcpServer() as any;
  const tools = server._registeredTools;
  assert.equal(tools["start_taste_session"]._meta.ui.resourceUri, "ui://taste/board.html");
  assert.deepEqual(tools["board_get_state"]._meta.ui.visibility, ["app"]);
});

test("in-chat views: listing, top picks, visualize, composer, results loop", async () => {
  const st = await runTool("start_taste_session", { query: "Kommode" }, "web");
  const sid = (st.data as any).state.session_id;
  const top = await runTool("show_top_picks", { session_id: sid }, "web");
  const picks = (top.data as any).picks;
  assert.equal((top.data as any).view, "top3");
  assert.equal(picks.length, 3);
  const id = picks[0].listing.id;
  const one = await runTool("show_listing", { listing_id: id, session_id: sid, pitch: "Passt." }, "web");
  assert.equal((one.data as any).view, "listing");
  assert.ok((one.data as any).listing.description !== undefined);
  const ranked = await runTool("board_get_ranked", { session_id: sid, n: 10 }, "web");
  assert.equal((ranked.data as any).items[0].rank, 1);
  await runTool("board_select", { session_id: sid, listing_id: id, selected: true }, "web");
  const again = await runTool("board_get_ranked", { session_id: sid, n: 5 }, "web");
  assert.deepEqual((again.data as any).state.selected, [id]);
  const viz = await runTool("visualize_selection", { listing_ids: [id] }, "web");
  assert.equal((viz.data as any).items.length, 1);
  const draft = await runTool("draft_seller_message", { drafts: [{ listing_id: id, message: "Hallo, noch da?" }] }, "web");
  assert.equal((draft.data as any).drafts[0].message, "Hallo, noch da?");
});
