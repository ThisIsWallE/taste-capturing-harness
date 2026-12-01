/**
 * Live benchmark: the same shopping task, done three ways by the same Claude model, without and with taste feedback.
 *
 *   approaches: 1. computer use    - screenshots of the human website + mouse/keyboard (computer_toolset_20260801)
 *               2. WebMCP          - the tools the same website registers on document.modelContext
 *               3. MCP             - the agent-native MCP server over the structured database (stdio)
 *
 *   per approach and trial, one conversation in two calls:
 *     call 1  the task. The agent answers with its TOP3 and six OPTIONS to show the user.
 *             → the "without taste" result (time, cost and TOP3 of call 1)
 *     input   a simulated user reacts to 5 of the 6 options (random which 5), from the ground truth:
 *             ❤ for listings in the top third of the user's order within budget, 👍 for other liked ones within budget,
 *             👎 for everything else (not liked, over the task's budget, or no stated price).
 *             MCP: the reactions go into the taste engine (as if swiped on the board) and the agent gets get_recommendations.
 *             Computer use / WebMCP: the reactions arrive as a chat message; the agent keeps working on the same page.
 *     call 2  the agent continues and answers with a new TOP3.
 *             → the "with taste" result (time, cost and tokens of call 1 + call 2, TOP3 of call 2)
 *
 *   Runs every benchmark set that has a ground truth (Kommode, Lampe, Couch- & Beistelltisch, Teppich; see
 *   src/benchmark/groundtruth.ts), each with its own task.
 *
 *   ANTHROPIC_API_KEY=... npm run bench:web                                  # all sets × 3 approaches, 1 trial each, Sonnet 5.5
 *   npm run bench:web -- --sets kommode,lampe --modes webmcp,mcp --trials 3 --model claude-haiku-5-5 --seed 7
 *   npm run bench:web -- --dry-run                                           # check ground truth + cost estimate, no API calls
 *   npm run bench:web -- --trials 3 --max-usd 15                             # stops before spending more than $15
 *   npm run bench:web -- --trials 15 --concurrency 8 --max-usd 60            # cells run in parallel (default 6 workers)
 *   npm run bench:web -- --trials 14 --merge taste-benchmark-<ts>.json --max-usd 40 --fit-cap
 *                                       # adds rounds to an earlier run (one merged result file); stops between whole rounds at the cap
 *   Every 30 s (--progress-every <s>) and after every cell the console shows: cells done, $ spent (+ running), and a
 *   prognosis of how many rounds will fit under the cap, the expected total cost and the expected finish time.
 *
 * Every TOP3 is scored against the user's ground truth (/benchmark → Ground truth): nDCG@3, picks in the user's
 * top 10, rank of the best pick. Writes eval/results/taste-benchmark-<timestamp>.json (shown on /benchmark → Results)
 * and prepends a table to eval/web-benchmark.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import puppeteer, { type Browser, type KeyInput, type Page } from "puppeteer-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApp } from "../src/web/server.ts";
import { allListings, getListing } from "../src/core/db.ts";
import { BENCH_SETS, benchSet, loadGT, ranking, scorePicks, withinBudget, type BenchSet } from "../src/benchmark/groundtruth.ts";
import { ROOT } from "../src/core/store.ts";
import { LIVE_DIR, LiveWriter, shotName, type LiveCell } from "../src/benchmark/live.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const MODES = arg("--modes", "cu,webmcp,mcp").split(",") as Mode[];
const TRIALS = Number(arg("--trials", "1"));
const MODEL = arg("--model", "claude-sonnet-5-5");
const MAX_STEPS = Number(arg("--max-steps", "40"));
const OPTIONS_SHOWN = 6, REACTIONS = 5;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const VIEW = { width: 1280, height: 800 };
// List prices in USD per 1M tokens (prompts <= 100K tokens for Haiku). Cache writes (5-minute) cost 1.25x input.
// Cache reads: Sonnet 5.5 $0.10 and Opus 5.5 $0.20 (both 0.05x input); Haiku 5.5 estimated at 0.1x input.
const PRICE: Record<string, { in: number; out: number; cacheRead: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2 },
};

type Mode = "cu" | "webmcp" | "mcp";
const MODE_LABEL: Record<Mode, string> = { cu: "Computer use (screenshots)", webmcp: "Browser + WebMCP tools", mcp: "Agent-native DB + MCP" };

// Seeded randomness for which options the simulated user reacts to (random per run unless --seed is given).
// Each cell gets its own stream derived from the seed, so results do not depend on which worker finishes first.
const SEED = Number(arg("--seed", String(Math.floor(Math.random() * 2 ** 31))));
const CONCURRENCY = Math.max(1, Number(arg("--concurrency", "6")));
const rngFor = (cellIndex: number) => { let s = (SEED + cellIndex * 2654435761) % 2 ** 32; return () => { s = (s * 1664525 + 1013904223) % 2 ** 32; return s / 2 ** 32; }; };

const taskFor = (b: BenchSet) =>
  `${b.task} Schau dir die Angebote auf KleinKram an und such mir die besten heraus. ` +
  `Antworte am Ende mit genau zwei Zeilen: "TOP3: <id>, <id>, <id>" (deine drei besten, beste zuerst) und ` +
  `"OPTIONS: <id>, <id>, <id>, <id>, <id>, <id>" (sechs Vorschläge, die ich bewerten kann, die TOP3 eingeschlossen). ` +
  `Die IDs sind die Listing-IDs (auf der Anzeigenseite als Anzeigen-ID zu sehen).`;

const SYSTEM: Record<Mode, string> = {
  cu: "You operate a web browser with the computer tools. The screen shows only the KleinKram website (a second-hand marketplace in Munich); there is no address bar or other app. Act autonomously within a turn: do not ask the user questions.",
  webmcp: "You operate the KleinKram website (a second-hand marketplace in Munich) that is open in a browser, through the tools the page exposes via WebMCP. Act autonomously within a turn: do not ask the user questions.",
  mcp: "You shop on KleinKram (a second-hand marketplace in Munich) through its MCP tools. Act autonomously within a turn: do not ask the user questions.",
};

/** Listing ids from one answer line ("TOP3:" / "OPTIONS:"); TOP3 falls back to any id in the answer. */
function parseIds(answer: string, label: "TOP3" | "OPTIONS", max: number): string[] {
  const line = answer.match(new RegExp(`${label}:([^\\n]*)`, "i"))?.[1] ?? (label === "TOP3" ? answer : "");
  const ids = [...line.matchAll(/(?:ka-)?(\d{9,11})/g)].map((m) => `ka-${m[1]}`);
  return [...new Set(ids)].filter((id) => allListings().some((l) => l.id === id)).slice(0, max);
}

// ---------------- simulated user: reacts like the ground truth says ----------------
type Signal = "love" | "like" | "dislike";
interface Reaction { listing_id: string; signal: Signal; title: string }
function simulateReactions(options: string[], set: string, rand: () => number): Reaction[] {
  // The user's order within the task's budget: something over budget gets a 👎, however nice it looks.
  const R = ranking(loadGT(set)).filter((id) => withinBudget(id, set));
  const pool = [...options];
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  return pool.slice(0, REACTIONS).map((id) => {
    const r = R.indexOf(id);
    const signal: Signal = r < 0 ? "dislike" : r < Math.ceil(R.length / 3) ? "love" : "like";
    return { listing_id: id, signal, title: getListing(id)?.title ?? id };
  });
}
const ICON: Record<Signal, string> = { love: "❤", like: "👍", dislike: "👎" };
const feedbackMessage = (rs: Reaction[], extra = "") =>
  `Danke! Mein Feedback zu deinen Vorschlägen:\n${rs.map((r) => `${ICON[r.signal]} ${r.listing_id} „${r.title}“`).join("\n")}\n` +
  `${extra}Berücksichtige das, schau gern nach weiteren Angeboten, und antworte am Ende wieder mit einer Zeile "TOP3: <id>, <id>, <id>".`;

// ---------------- shared agent loop ----------------
// Retries are done here, not in the SDK, so the time spent on rate limits (429) and overload (529) can be kept out of
// a run's seconds: with several cells in parallel those waits come from the benchmark setup, not from the approach.
const client = new Anthropic({ maxRetries: 0 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function createWithRetry(params: Anthropic.MessageCreateParamsNonStreaming): Promise<{ res: Anthropic.Message; ms: number; waitedMs: number }> {
  let waitedMs = 0;
  for (let attempt = 0; ; attempt++) {
    const t = performance.now();
    try {
      const res = await client.messages.create(params);
      return { res, ms: performance.now() - t, waitedMs };
    } catch (e: any) {
      const status = Number(e?.status);
      const retryable = status === 429 || status === 529 || status >= 500 || e instanceof Anthropic.APIConnectionError;
      if (!retryable || attempt >= 8) throw e;
      const h = e?.headers;
      const ra = Number(typeof h?.get === "function" ? h.get("retry-after") : h?.["retry-after"]);
      const backoff = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(30_000, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);
      await sleep(backoff);
      waitedMs += performance.now() - t; // the failed attempt and the backoff
    }
  }
}

interface Metrics {
  seconds: number; api_calls: number; tool_calls: number; screenshots: number;
  /** seconds = api_seconds (model answering, successful calls) + local_seconds (tools: browser, WebMCP, MCP). Not included: rate-limit waits. */
  api_seconds: number; local_seconds: number; waited_seconds: number;
  tokens: { input: number; output: number; cache_write: number; cache_read: number }; usd: number; stopped: string; answer: string; trace: string[];
}
interface Run extends Metrics {
  set: string; mode: Mode; taste: boolean; trial: number; model: string; picks: string[];
  options?: string[]; reactions?: Reaction[]; calls?: { call: number; seconds: number; usd: number; tool_calls: number; tokens: number }[];
}

type Executor = (block: Anthropic.ToolUseBlock) => Promise<Anthropic.ToolResultBlockParam>;

interface LiveHook { cell: LiveCell; page: Page | null; base: { seconds: number; usd: number; tokens: number; steps: number; tool_calls: number } }
const p$ = () => PRICE[MODEL] ?? PRICE["claude-haiku-5-5"];
const costOf = (t: Metrics["tokens"]) => { const p = p$(); return (t.input * p.in + t.cache_write * p.in * 1.25 + t.cache_read * p.cacheRead + t.output * p.out) / 1e6; };

/** Runs the agent until it stops calling tools. Appends to `messages`, so a later call continues the same conversation. */
async function agentLoop(mode: Mode, messages: Anthropic.MessageParam[], tools: unknown[], execute: Executor, hook?: LiveHook): Promise<Metrics> {
  const tokens = { input: 0, output: 0, cache_write: 0, cache_read: 0 };
  const trace: string[] = [];
  let api = 0, toolCalls = 0, screenshots = 0, answer = "", stopped = "max_steps";
  const t0 = performance.now();
  let overhead = 0; // live-view snapshots and rate-limit waits: not part of the agent's time
  let apiMs = 0, localMs = 0, waitedTotal = 0;
  const report = () => {
    if (!hook || !live) return;
    const c = hook.cell;
    c.steps = hook.base.steps + api; c.tool_calls = hook.base.tool_calls + toolCalls;
    c.seconds = +(hook.base.seconds + (performance.now() - t0 - overhead) / 1000).toFixed(1);
    c.usd = +(hook.base.usd + costOf(tokens)).toFixed(5);
    c.tokens = hook.base.tokens + tokens.input + tokens.cache_write + tokens.cache_read + tokens.output;
    live.flush();
  };
  const snapshot = async () => {
    if (!hook?.page || !live) return;
    const s0 = performance.now();
    try {
      await hook.page.screenshot({ path: path.join(LIVE_DIR, shotName(hook.cell.key)) as `${string}.jpeg`, type: "jpeg", quality: 55 });
      hook.cell.shot = (hook.cell.shot ?? 0) + 1;
    } catch {}
    overhead += performance.now() - s0;
  };
  await snapshot();
  for (let step = 0; step < MAX_STEPS; step++) {
    const { res, ms, waitedMs } = await createWithRetry({
      model: MODEL,
      max_tokens: 8000,
      system: SYSTEM[mode],
      tools: tools as Anthropic.ToolUnion[],
      messages,
      cache_control: { type: "ephemeral" },
    } as Anthropic.MessageCreateParamsNonStreaming);
    apiMs += ms; waitedTotal += waitedMs; overhead += waitedMs;
    api++;
    tokens.input += res.usage.input_tokens;
    tokens.output += res.usage.output_tokens;
    tokens.cache_write += res.usage.cache_creation_input_tokens ?? 0;
    tokens.cache_read += res.usage.cache_read_input_tokens ?? 0;
    messages.push({ role: "assistant", content: res.content });
    report();
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join(" ").trim();
    if (text) answer = text;
    if (res.stop_reason === "refusal") { stopped = "refusal"; break; }
    const uses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (!uses.length) { stopped = res.stop_reason ?? "end"; break; }
    const results: Anthropic.ToolResultBlockParam[] = [];
    let failed = false;
    for (const u of uses) {
      toolCalls++;
      if (u.name === "screenshot") screenshots++;
      trace.push(`${u.name}${Object.keys(u.input as object).length ? " " + JSON.stringify(u.input).slice(0, 120) : ""}`);
      if (failed) { results.push(withToolset(u, { type: "tool_result", tool_use_id: u.id, is_error: true, content: "Not executed: an earlier computer action in this turn failed." })); continue; }
      const detail = Object.keys(u.input as object).length ? JSON.stringify(u.input).slice(0, 140) : "";
      try {
        const tl = performance.now();
        try { results.push(await execute(u)); } finally { localMs += performance.now() - tl; }
        hook?.cell.recent.push({ t: new Date().toISOString(), name: u.name, detail });
      } catch (e: any) {
        failed = mode === "cu";
        results.push(withToolset(u, { type: "tool_result", tool_use_id: u.id, is_error: true, content: String(e?.message ?? e).slice(0, 500) }));
        hook?.cell.recent.push({ t: new Date().toISOString(), name: u.name, detail: String(e?.message ?? e).slice(0, 140), error: true });
      }
      if (hook && hook.cell.recent.length > 12) hook.cell.recent.shift();
    }
    messages.push({ role: "user", content: results });
    await snapshot();
    report();
  }
  const usd = costOf(tokens);
  return { answer: answer.slice(0, 1500), seconds: +((performance.now() - t0 - overhead) / 1000).toFixed(1),
    api_seconds: +(apiMs / 1000).toFixed(1), local_seconds: +(localMs / 1000).toFixed(1), waited_seconds: +(waitedTotal / 1000).toFixed(1), api_calls: api, tool_calls: toolCalls, screenshots, tokens, usd: +usd.toFixed(5), stopped, trace };
}

const totalTokens = (m: Metrics) => m.tokens.input + m.tokens.cache_write + m.tokens.cache_read + m.tokens.output;
function sum(a: Metrics, b: Metrics): Metrics {
  return {
    seconds: +(a.seconds + b.seconds).toFixed(1),
    api_seconds: +(a.api_seconds + b.api_seconds).toFixed(1), local_seconds: +(a.local_seconds + b.local_seconds).toFixed(1), waited_seconds: +(a.waited_seconds + b.waited_seconds).toFixed(1), api_calls: a.api_calls + b.api_calls, tool_calls: a.tool_calls + b.tool_calls, screenshots: a.screenshots + b.screenshots,
    tokens: { input: a.tokens.input + b.tokens.input, output: a.tokens.output + b.tokens.output, cache_write: a.tokens.cache_write + b.tokens.cache_write, cache_read: a.tokens.cache_read + b.tokens.cache_read },
    usd: +(a.usd + b.usd).toFixed(5), stopped: b.stopped, answer: b.answer, trace: [...a.trace, "── user feedback ──", ...b.trace],
  };
}

/** Computer-toolset results must echo toolset_name; custom tool results must not carry it. */
function withToolset(u: Anthropic.ToolUseBlock, r: Anthropic.ToolResultBlockParam): Anthropic.ToolResultBlockParam {
  const ts = (u as unknown as { toolset_name?: string }).toolset_name;
  return ts ? ({ ...r, toolset_name: ts } as Anthropic.ToolResultBlockParam) : r;
}

// ---------------- mode 1: computer use ----------------
const KEYS: Record<string, KeyInput> = {
  return: "Enter", enter: "Enter", kp_enter: "Enter", backspace: "Backspace", tab: "Tab", escape: "Escape", esc: "Escape", space: "Space", delete: "Delete",
  page_down: "PageDown", pagedown: "PageDown", page_up: "PageUp", pageup: "PageUp", home: "Home", end: "End",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", ctrl: "Control", control: "Control", alt: "Alt", shift: "Shift", super: "Meta", cmd: "Meta", meta: "Meta",
};
const keyOf = (k: string) => KEYS[k.toLowerCase()] ?? ((k.length === 1 ? k : k[0].toUpperCase() + k.slice(1)) as KeyInput);

async function pressCombo(page: Page, combo: string, repeat = 1) {
  const parts = combo.split("+").map(keyOf);
  for (let i = 0; i < repeat; i++) {
    for (const k of parts.slice(0, -1)) await page.keyboard.down(k);
    await page.keyboard.press(parts[parts.length - 1]);
    for (const k of parts.slice(0, -1).reverse()) await page.keyboard.up(k);
  }
}
async function withModifiers(page: Page, text: string | undefined, fn: () => Promise<void>) {
  const mods = text ? text.split("+").map(keyOf) : [];
  for (const m of mods) await page.keyboard.down(m);
  try { await fn(); } finally { for (const m of mods.reverse()) await page.keyboard.up(m); }
}

function computerExecutor(page: Page): Executor {
  let cursor: [number, number] = [VIEW.width / 2, VIEW.height / 2];
  const settle = () => new Promise((r) => setTimeout(r, 350));
  const ok = (u: Anthropic.ToolUseBlock, text = "OK") => withToolset(u, { type: "tool_result", tool_use_id: u.id, content: text });
  const shot = async (u: Anthropic.ToolUseBlock, clip?: { x: number; y: number; width: number; height: number }) =>
    withToolset(u, { type: "tool_result", tool_use_id: u.id, content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: (await page.screenshot({ type: "png", encoding: "base64", ...(clip ? { clip } : {}) })) as string } }] });
  return async (u) => {
    const i = u.input as any;
    const at = (c?: [number, number]) => (c ? (cursor = [c[0], c[1]]) : cursor);
    switch (u.name) {
      case "screenshot": return shot(u);
      case "zoom": { const [x0, y0, x1, y1] = i.region; return shot(u, { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) }); }
      case "left_click": case "right_click": case "middle_click": case "double_click": case "triple_click": {
        const [x, y] = at(i.coordinate);
        const button = u.name === "right_click" ? "right" : u.name === "middle_click" ? "middle" : "left";
        const count = u.name === "double_click" ? 2 : u.name === "triple_click" ? 3 : 1;
        await withModifiers(page, i.text, () => page.mouse.click(x, y, { button, count }));
        await settle(); return ok(u);
      }
      case "left_click_drag": {
        const [sx, sy] = i.start_coordinate, [ex, ey] = i.coordinate;
        await page.mouse.move(sx, sy); await page.mouse.down(); await page.mouse.move(ex, ey, { steps: 8 }); await page.mouse.up();
        cursor = [ex, ey]; await settle(); return ok(u);
      }
      case "mouse_move": { const [x, y] = at(i.coordinate); await page.mouse.move(x, y); return ok(u); }
      case "left_mouse_down": await page.mouse.down(); return ok(u);
      case "left_mouse_up": await page.mouse.up(); await settle(); return ok(u);
      case "cursor_position": return ok(u, `X=${cursor[0]}, Y=${cursor[1]}`);
      case "scroll": {
        const [x, y] = at(i.coordinate); await page.mouse.move(x, y);
        const d = 100 * (i.scroll_amount ?? 3), dir = i.scroll_direction;
        await withModifiers(page, i.text, () => page.mouse.wheel({ deltaX: dir === "left" ? -d : dir === "right" ? d : 0, deltaY: dir === "up" ? -d : dir === "down" ? d : 0 }));
        await settle(); return ok(u);
      }
      case "type": await page.keyboard.type(String(i.text ?? ""), { delay: 5 }); await settle(); return ok(u);
      case "key": await pressCombo(page, String(i.text), i.repeat ?? 1); await settle(); return ok(u);
      case "hold_key": { const k = keyOf(String(i.text)); await page.keyboard.down(k); await new Promise((r) => setTimeout(r, Math.min(10, i.duration ?? 1) * 1000)); await page.keyboard.up(k); return ok(u); }
      case "wait": await new Promise((r) => setTimeout(r, Math.min(10, i.duration ?? 1) * 1000)); return ok(u);
      default: throw new Error(`Unsupported action ${u.name}`);
    }
  };
}

// ---------------- mode 2: WebMCP ----------------
async function webmcpTools(page: Page) {
  const tools = await page.evaluate(async () => {
    const mc = (document as any).modelContext ?? (navigator as any).modelContext ?? (window as any).modelContext;
    return (await mc.getTools()).map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  });
  return tools.map((t: any) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? { type: "object", properties: {} } }));
}
function webmcpExecutor(page: Page, origin: string): Executor {
  return async (u) => {
    const out = (await page.evaluate(async (name, input) => {
      const mc = (document as any).modelContext ?? (navigator as any).modelContext ?? (window as any).modelContext;
      return mc.executeTool(name, input);
    }, u.name, u.input as object)) as string;
    // A photo URL comes back as an image, so the agent can judge the look like a human would.
    let parsed: any; try { parsed = JSON.parse(out); } catch { parsed = null; }
    if (parsed?.image_url && String(parsed.image_url).startsWith(origin)) {
      const buf = Buffer.from(await (await fetch(parsed.image_url)).arrayBuffer());
      return { type: "tool_result", tool_use_id: u.id, content: [{ type: "text", text: out }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: buf.toString("base64") } }] };
    }
    return { type: "tool_result", tool_use_id: u.id, content: out.slice(0, 20000) };
  };
}

// ---------------- mode 3: MCP ----------------
const MCP_TASTE_TOOLS = new Set(["search_listings", "get_listing", "list_attributes", "get_recommendations"]);
// The benchmark's MCP server gets an empty long-term profile, so the taste engine only knows this run's reactions.
async function mcpClient() {
  const BENCH_PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "taste-bench-profile-"));
  const c = new Client({ name: "web-benchmark", version: "0.1.0" });
  await c.connect(new StdioClientTransport({ command: path.join(ROOT, "node_modules", ".bin", "tsx"), args: [path.join(ROOT, "src", "mcp", "stdio.ts")], env: { ...process.env, TASTE_NO_WEB: "1", TASTE_PROFILE_DIR: BENCH_PROFILE } as Record<string, string>, stderr: "ignore" }));
  const listed = (await c.listTools()).tools;
  const toolsFor = (allowed: Set<string>) => listed.filter((t) => allowed.has(t.name)).map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  const exec: Executor = async (u) => {
    const r: any = await c.callTool({ name: u.name, arguments: u.input as Record<string, unknown> });
    const text = (r.content ?? []).filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
    return { type: "tool_result", tool_use_id: u.id, content: text.slice(0, 20000) || "(empty)", ...(r.isError ? { is_error: true } : {}) };
  };
  // One tool list for both calls: the API binds thinking blocks to the tool list, so changing it mid-conversation is rejected.
  // In call 1 get_recommendations is listed but useless: it needs the session_id the user only provides after swiping.
  const tools = toolsFor(MCP_TASTE_TOOLS);
  return { c, before: tools, after: tools, exec };
}

/** What the board does when the user swipes: a taste session holding the reactions (UI calls, no model tokens). */
async function boardSwipes(c: Client, reactions: Reaction[], b: BenchSet): Promise<string> {
  const started: any = await c.callTool({ name: "start_taste_session", arguments: { query: b.board.query, category: b.board.category } });
  const sid = started.structuredContent?.state?.session_id;
  if (!sid) throw new Error("could not start a taste session");
  await c.callTool({ name: "submit_feedback", arguments: { session_id: sid, feedback: reactions.map(({ listing_id, signal }) => ({ listing_id, signal })), next_batch: false } });
  return sid;
}

// ---------------- main ----------------
const server = createApp().listen(0);
await new Promise((r) => server.once("listening", r));
const ORIGIN = `http://localhost:${(server.address() as AddressInfo).port}`;
const requested = args.includes("--sets") ? arg("--sets", "").split(",") : BENCH_SETS.map((b) => b.key);
const SETS = requested.map(benchSet).filter((b) => {
  const n = ranking(loadGT(b.key)).length;
  if (!n) console.error(`skipping set "${b.key}": no ground truth yet (/benchmark → Ground truth)`);
  return n > 0;
});
if (!SETS.length) { console.error("error: no ground truth yet. Build one on /benchmark → Ground truth first: the simulated user reacts with it."); process.exit(1); }
console.error(`benchmark site: ${ORIGIN} · model ${MODEL} · sets ${SETS.map((b) => `${b.key} (${ranking(loadGT(b.key)).length} ranked)`).join(", ")} · modes ${MODES.join(", ")} · ${TRIALS} trial(s) · seed ${SEED}`);

// Cost guard: estimate from the newest earlier run with the same model (the "with taste" run holds both calls).
const MAX_USD = Number(arg("--max-usd", "15"));
let perCell: (set: string, mode: Mode) => number = () => 0;
function estimateUsd(): { usd: number; basis: string } {
  const dir = path.join(HERE, "results");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("taste-benchmark-")).sort().reverse() : [];
  for (const f of files) {
    const prev: { model: string; runs: Run[] } = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (prev.model !== MODEL) continue;
    const mean = (rs: Run[]) => (rs.length ? rs.reduce((a, r) => a + r.usd, 0) / rs.length : null);
    const per = (set: string, mode: Mode) => mean(prev.runs.filter((r) => r.taste && r.mode === mode && r.set === set)) ?? mean(prev.runs.filter((r) => r.taste && r.mode === mode)) ?? 0;
    perCell = per;
    const usd = TRIALS * SETS.reduce((a, b) => a + MODES.reduce((c, m) => c + per(b.key, m), 0), 0);
    return { usd, basis: f };
  }
  return { usd: NaN, basis: "no earlier run with this model" };
}
const estimate = estimateUsd();
console.error(`estimated cost: ${Number.isNaN(estimate.usd) ? "unknown" : `$${estimate.usd.toFixed(2)}`} (basis: ${estimate.basis}) · cap --max-usd ${MAX_USD}`);
// One round = every set × approach once. The cap is enforced per round, so a stop never leaves a round half done.
const ROUND_USD = SETS.reduce((a, b) => a + MODES.reduce((c, m) => c + perCell(b.key, m), 0), 0);
const FIT_CAP = args.includes("--fit-cap");
if (estimate.usd > MAX_USD) {
  if (!FIT_CAP) { console.error(`error: the estimate is above --max-usd ${MAX_USD}. Lower --trials/--sets/--modes, raise the cap, or pass --fit-cap to run as many whole rounds as fit.`); server.close(); process.exit(1); }
  console.error(`--fit-cap: about ${Math.floor(MAX_USD / ROUND_USD)} of ${TRIALS} rounds fit under $${MAX_USD} ($${ROUND_USD.toFixed(2)} per round)`);
}
let spent = 0;      // actual cost of finished cells
let pendingEst = 0; // estimated cost of started rounds' cells that have not finished yet

// --merge <results file>: the new rounds continue that run's trial numbers and the result file holds both.
const MERGE = args.includes("--merge") ? arg("--merge", "") : "";
const MERGED: { file: string; runs: Run[] } | null = MERGE ? (() => {
  const f = fs.existsSync(MERGE) ? MERGE : path.join(HERE, "results", MERGE);
  const prev: { model: string; runs: (Run & { score?: unknown })[] } = JSON.parse(fs.readFileSync(f, "utf8"));
  if (prev.model !== MODEL) { console.error(`error: --merge ${MERGE} was run with ${prev.model}, not ${MODEL}`); process.exit(1); }
  return { file: path.basename(f), runs: prev.runs.map(({ score, ...r }) => r as Run) };
})() : null;
// Per approach: a rerun of only some approaches (--modes cu) continues their own numbering.
const OFFSET = MERGED ? Math.max(0, ...MERGED.runs.filter((r) => MODES.includes(r.mode)).map((r) => r.trial)) : 0;
if (MERGED) console.error(`merging ${MERGED.runs.length} runs from ${MERGED.file}; new rounds are ${OFFSET + 1}–${OFFSET + TRIALS}`);
if (args.includes("--dry-run")) { server.close(); process.exit(0); }
const cellKey = (set: string, mode: Mode, trial: number) => `${set}-${mode}-${trial}`;
const live: LiveWriter | null = args.includes("--no-live") ? null : new LiveWriter({
  model: MODEL, started_at: new Date().toISOString(), seed: SEED, trials: TRIALS, sets: SETS.map((b) => ({ key: b.key, label: b.label })), modes: MODES,
  cells: Array.from({ length: TRIALS }, (_, i) => SETS.flatMap((b) => MODES.map((m): LiveCell => ({ key: cellKey(b.key, m, OFFSET + i + 1), set: b.key, label: b.label, mode: m, trial: OFFSET + i + 1, status: "queued", steps: 0, tool_calls: 0, seconds: 0, usd: 0, tokens: 0, recent: [] })))).flat(),
});
const ICONS: Record<string, string> = { love: "❤", like: "👍", dislike: "👎" };
const log = (r: Run) => console.error(`[${r.set} · ${r.mode} ${r.taste ? "with taste" : "no taste  "} #${r.trial}] picks=${r.picks.join(",") || "–"} nDCG@3=${scorePicks(r.picks, r.set).ndcg3 ?? "n/a"} ${r.seconds}s (api ${r.api_seconds} + local ${r.local_seconds}${r.waited_seconds ? `, waited ${r.waited_seconds}` : ""}) ${r.api_calls} calls ${r.tool_calls} tools $${r.usd} (${r.stopped})`);
const runs: Run[] = [];
const errors: string[] = [];
// Jobs, slowest approach first (computer use takes ~10x longer than MCP): longest-first scheduling keeps the
// last workers from idling behind one long CU cell at the end.
const ORDER: Record<Mode, number> = { cu: 0, webmcp: 1, mcp: 2 };
interface Job { index: number; trial: number; b: BenchSet; mode: Mode }
const jobs: Job[] = [];
for (let trial = OFFSET + 1; trial <= OFFSET + TRIALS; trial++) for (const b of SETS) for (const mode of MODES) jobs.push({ index: jobs.length, trial, b, mode });
// Round by round (so the cap stops between rounds), slowest approach first within a round.
const queue = [...jobs].sort((x, y) => x.trial - y.trial || ORDER[x.mode] - ORDER[y.mode] || x.index - y.index);
const startedRounds = new Set<number>();
const doneCells: { mode: Mode; usd: number }[] = [];
const finishedKeys = new Set<string>(); // every cell that ended, ok or failed
const T0 = Date.now();
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
fs.mkdirSync(path.join(HERE, "results"), { recursive: true });
const RESULT_FILE = path.join(HERE, "results", `taste-benchmark-${stamp}.json`);
const design = { sets: SETS.map((b) => ({ key: b.key, label: b.label, task: b.task })), options_shown: OPTIONS_SHOWN, reactions: REACTIONS, seed: SEED, concurrency: CONCURRENCY, merged_from: MERGED?.file, with_taste: "call 1 + simulated reactions to 5 of the 6 options + call 2; time, cost and tokens are both calls summed" };
// Store each run's score and a snapshot of the ground truth it was scored against, so the results stay readable
// (e.g. on the hosted demo) even where that personal ground truth is not on disk.
const ground_truth = Object.fromEntries(SETS.map((b) => [b.key, loadGT(b.key)]));
/** Written after every cell, so a crash or Ctrl-C keeps what is done. */
const saveResults = () => {
  const scored = [...(MERGED?.runs ?? []), ...runs].map((r) => ({ ...r, score: scorePicks(r.picks, r.set) }));
  const trials = new Set(scored.map((r) => r.trial)).size;
  fs.writeFileSync(RESULT_FILE, JSON.stringify({ task: taskFor(BENCH_SETS[0]), model: MODEL, trials, design, ground_truth, errors, runs: scored }, null, 2));
};

interface Worker { id: number; browser: Browser | null }
async function runCell(job: Job, worker: Worker) {
  const { trial, b, mode } = job;
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: taskFor(b) }];
  const cell = live?.cell(cellKey(b.key, mode, trial));
  let page: Page | null = null;
  let mcp: Awaited<ReturnType<typeof mcpClient>> | null = null;
  try {
    let tools1: unknown[], tools2: unknown[], exec: Executor;
    if (mode === "mcp") {
      mcp = await mcpClient();
      tools1 = mcp.before; tools2 = mcp.after; exec = mcp.exec;
    } else {
      worker.browser ??= await puppeteer.launch({ executablePath: CHROME, headless: true, defaultViewport: VIEW });
      page = await worker.browser.newPage();
      // Computer use gets a page without WebMCP tools; the WebMCP agent gets the same page with them.
      // Page setup is not part of the agent's time. With many Chromes starting at once (--concurrency 12 on 8 cores) the
      // first load can take longer than puppeteer's 30 s default, so allow 90 s and one reload before failing the cell.
      for (let attempt = 1; ; attempt++) {
        try {
          await page.goto(`${ORIGIN}/shop?nohood${mode === "cu" ? "&nowebmcp" : ""}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
          await page.waitForFunction(() => (window as any).__webmcpReady && document.querySelectorAll("#results a.ad").length > 0, { timeout: 90_000 });
          break;
        } catch (e) {
          if (attempt >= 2) throw e;
          console.error(`[${b.key} · ${mode} #${trial}] page setup slow (${(e as Error).message}), reloading`);
        }
      }
      tools1 = tools2 = mode === "cu" ? [{ type: "computer_toolset_20260801" }] : await webmcpTools(page);
      exec = mode === "cu" ? computerExecutor(page) : webmcpExecutor(page, ORIGIN);
    }

    // call 1: the task → "without taste"
    if (cell) { cell.status = "call 1"; cell.started_at = new Date().toISOString(); live!.event(`${b.label} · ${MODE_LABEL[mode]}: call 1 started`); }
    const zero = { seconds: 0, usd: 0, tokens: 0, steps: 0, tool_calls: 0 };
    const m1 = await agentLoop(mode, messages, tools1, exec, cell ? { cell, page, base: zero } : undefined);
    const top1 = parseIds(m1.answer, "TOP3", 3);
    let options = parseIds(m1.answer, "OPTIONS", OPTIONS_SHOWN);
    if (options.length < REACTIONS) options = [...new Set([...options, ...top1])];
    const r1: Run = { ...m1, set: b.key, mode, taste: false, trial, model: MODEL, picks: top1, options };
    runs.push(r1); log(r1);
    if (cell) { cell.status = "feedback"; cell.picks1 = top1; cell.ndcg1 = scorePicks(top1, b.key).ndcg3; live!.event(`${b.label} · ${MODE_LABEL[mode]}: call 1 done in ${m1.seconds} s, nDCG@3 ${cell.ndcg1 ?? "–"}`); }

    // the user reacts to 5 of the shown options
    const reactions = simulateReactions(options, b.key, rngFor(job.index));
    if (!reactions.length) { spent += m1.usd; doneCells.push({ mode, usd: m1.usd }); console.error(`[${b.key} · ${mode} #${trial}] no options to react to; skipping the taste call`); return; }
    let extra = "";
    if (mode === "mcp") {
      const sid = await boardSwipes(mcp!.c, reactions, b);
      extra = `Ich habe die Vorschläge auf dem Swipe-Board bewertet; die Taste-Engine hat daraus gelernt (session_id "${sid}"). get_recommendations rankt die Angebote jetzt nach meinem Geschmack.\n`;
    }
    messages.push({ role: "user", content: feedbackMessage(reactions, extra) });
    if (cell) { cell.reactions = reactions.map(({ listing_id, signal, title }) => ({ listing_id, signal, title })); live!.event(`${b.label} · ${MODE_LABEL[mode]}: feedback ${reactions.map((r) => ICONS[r.signal]).join(" ")}`); }

    // call 2: continue the same conversation → "with taste" (both calls summed)
    if (cell) { cell.status = "call 2"; live!.flush(); }
    const m2 = await agentLoop(mode, messages, tools2, exec, cell ? { cell, page, base: { seconds: m1.seconds, usd: m1.usd, tokens: totalTokens(m1), steps: m1.api_calls, tool_calls: m1.tool_calls } } : undefined);
    const r2: Run = {
      ...sum(m1, m2), set: b.key, mode, taste: true, trial, model: MODEL, picks: parseIds(m2.answer, "TOP3", 3), options, reactions,
      calls: [m1, m2].map((m, i) => ({ call: i + 1, seconds: m.seconds, usd: m.usd, tool_calls: m.tool_calls, tokens: totalTokens(m) })),
    };
    runs.push(r2); log(r2);
    spent += r2.usd; doneCells.push({ mode, usd: r2.usd });
    if (cell) { cell.status = "done"; cell.picks2 = r2.picks; cell.ndcg2 = scorePicks(r2.picks, b.key).ndcg3; cell.finished_at = new Date().toISOString(); cell.seconds = r2.seconds; cell.usd = r2.usd; live!.event(`${b.label} · ${MODE_LABEL[mode]}: done, nDCG@3 ${cell.ndcg1 ?? "–"} → ${cell.ndcg2 ?? "–"}, ${r2.seconds} s, $${r2.usd.toFixed(4)}`); }
  } catch (e: any) {
    if (cell) { cell.status = "error"; cell.error = String(e?.message ?? e).slice(0, 300); live!.event(`${b.label} · ${MODE_LABEL[mode]}: error: ${cell.error}`); }
    if (cell) { spent += cell.usd; doneCells.push({ mode, usd: cell.usd }); }
    errors.push(`${b.key} · ${mode} #${trial}: ${String(e?.message ?? e).slice(0, 300)}`);
    console.error(`[${b.key} · ${mode} #${trial}] error: ${String(e?.message ?? e).slice(0, 300)}`);
  } finally {
    pendingEst -= perCell(b.key, mode);
    finishedKeys.add(cellKey(b.key, mode, trial));
    await page?.close();
    await mcp?.c.close();
    saveResults();
  }
}

console.error(`${jobs.length} cells on ${Math.min(CONCURRENCY, jobs.length)} workers`);
// ---------------- console progress: cost so far and a prognosis ----------------
/** Expected cost of one cell: this run's mean for the approach once 2+ cells are done, else the earlier run's number. */
function cellEstimate(set: string, mode: Mode): number {
  const seen = doneCells.filter((c) => c.mode === mode);
  return seen.length >= 2 ? seen.reduce((a, c) => a + c.usd, 0) / seen.length : perCell(set, mode);
}
const fmtMin = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
function progressLine(): string {
  // Cost of cells still running (live view only; with --no-live they count once they finish).
  const running = live ? live.state.cells.filter((c) => ["call 1", "feedback", "call 2"].includes(c.status)).reduce((a, c) => a + c.usd, 0) : 0;
  const now = spent + running;
  // Prognosis: finish every started round, then add queued rounds while they fit under the cap (as the workers will).
  let projected = spent;
  for (const j of jobs) if (startedRounds.has(j.trial) && !finishedKeys.has(cellKey(j.b.key, j.mode, j.trial))) projected += cellEstimate(j.b.key, j.mode);
  let rounds = startedRounds.size;
  const queuedRounds = [...new Set(queue.map((j) => j.trial))];
  for (const t of queuedRounds) {
    const r = jobs.filter((j) => j.trial === t).reduce((a, j) => a + cellEstimate(j.b.key, j.mode), 0);
    if (projected + r > MAX_USD) break;
    projected += r; rounds++;
  }
  // Time: cost and time move together (computer use is both the slowest and the priciest), so scale elapsed time by cost.
  const elapsed = Date.now() - T0;
  const left = now > 0.05 ? (elapsed * Math.max(0, projected - now)) / now : NaN;
  const eta = Number.isNaN(left) ? "?" : `${new Date(Date.now() + left).toTimeString().slice(0, 5)} (in ${fmtMin(left)})`;
  const total = OFFSET + rounds;
  return `⏱ ${new Date().toTimeString().slice(0, 8)} · ${finishedKeys.size}/${jobs.length} cells${errors.length ? ` (${errors.length} failed)` : ""} · rounds started ${startedRounds.size}/${TRIALS} · ` +
    `spent $${spent.toFixed(2)}${running ? ` (+$${running.toFixed(2)} running)` : ""} of $${MAX_USD} · ` +
    `prognosis: ${rounds} new round(s) → ${total} per cell, ~$${projected.toFixed(2)}, done ~${eta} · elapsed ${fmtMin(elapsed)}`;
}
const PROGRESS_EVERY = Number(arg("--progress-every", "30")) * 1000;
const ticker = setInterval(() => console.error(progressLine()), PROGRESS_EVERY);

const workers: Worker[] = Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, (_, id) => ({ id, browser: null }));
// Ctrl+C must close the headless Chromes: otherwise they outlive the run, keep rendering the shop, and slow down
// (and time out) every later run on this machine.
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => {
  console.error(`\n${sig}: closing ${workers.filter((w) => w.browser).length} browser(s)… results so far are saved in ${RESULT_FILE}`);
  for (const w of workers) w.browser?.process()?.kill("SIGKILL");
  process.exit(130);
});
try {
  await Promise.all(workers.map(async (w) => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (!startedRounds.has(job.trial)) {
        if (spent + pendingEst + ROUND_USD > MAX_USD) {
          console.error(`stopping before round ${job.trial}: spent $${spent.toFixed(2)} + ~$${pendingEst.toFixed(2)} running + ~$${ROUND_USD.toFixed(2)} for the round > --max-usd ${MAX_USD}`);
          queue.length = 0; break;
        }
        startedRounds.add(job.trial);
        pendingEst += ROUND_USD;
        live?.event(`Round ${job.trial} started (spent so far $${spent.toFixed(2)})`);
      }
      await runCell(job, w);
      console.error(progressLine());
    }
  }));
} finally {
  clearInterval(ticker);
  console.error(progressLine());
  await Promise.all(workers.map((w) => w.browser?.close()));
  server.close();
  if (live) { live.state.finished_at = new Date().toISOString(); live.event(`Benchmark finished${errors.length ? ` (${errors.length} error(s))` : ""}`); }
  saveResults();
}
// From here on `runs` holds the merged runs too (for the sort and the Markdown report), so saveResults must not add them again.
runs.unshift(...(MERGED?.runs ?? [])); if (MERGED) MERGED.runs = [];
runs.sort((x, y) => x.trial - y.trial || SETS.findIndex((b) => b.key === x.set) - SETS.findIndex((b) => b.key === y.set) || ORDER[x.mode] - ORDER[y.mode] || Number(x.taste) - Number(y.taste));
saveResults();
if (errors.length) console.error(`${errors.length} cell(s) failed:\n${errors.join("\n")}`);

// ---------------- report ----------------
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const cell = (rs: Run[]) => (rs.length ? `${avg(rs.map((x) => scorePicks(x.picks, x.set).ndcg3 ?? 0)).toFixed(2)} · ${avg(rs.map((x) => x.seconds)).toFixed(0)} s · $${avg(rs.map((x) => x.usd)).toFixed(4)}` : "–");
// Report every approach in the (merged) runs, not only the ones this run ran, with its own trial count.
const REPORT_MODES = (Object.keys(MODE_LABEL) as Mode[]).filter((m) => runs.some((r) => r.mode === m));
const trialsOf = (m: Mode) => new Set(runs.filter((r) => r.mode === m).map((r) => r.trial)).size;
const table = (filter: (r: Run) => boolean) => [
  "| Approach | Without taste (call 1) | With taste feedback (call 1 + 2) |",
  "|---|---|---|",
  ...REPORT_MODES.map((m) => `| ${MODE_LABEL[m]} (${trialsOf(m)}×) | ${cell(runs.filter((x) => filter(x) && x.mode === m && !x.taste))} | ${cell(runs.filter((x) => filter(x) && x.mode === m && x.taste))} |`),
];
const md = [
  `## Run ${stamp} · ${MODEL} · ${REPORT_MODES.map((m) => `${trialsOf(m)}× ${m}`).join(", ")} trial(s) per set · seed ${SEED}${MERGED ? ` · includes ${MERGED.file}` : ""}`,
  "",
  `"Without taste" is call 1. "With taste" is call 1, then the simulated user reacts to ${REACTIONS} of the ${OPTIONS_SHOWN} shown options, then call 2: its time and cost are both calls summed, its TOP3 comes from call 2. Each cell: nDCG@3 against the ground truth · time per task · estimated cost per task. (N×) = trials per set.`,
  "",
  ...(SETS.length > 1 ? [`### Average over all ${SETS.length} sets`, "", ...table(() => true), ""] : []),
  ...SETS.flatMap((b) => [`### ${b.label}: ${b.task} (${ranking(loadGT(b.key)).length} ranked listings)`, "", ...table((r) => r.set === b.key), ""]),
  "Scores are as of this run. /benchmark → Results re-scores them against the current ground truth when one exists, otherwise against the snapshot stored with the run.",
  "",
].join("\n");
const mdFile = path.join(HERE, "web-benchmark.md");
if (!fs.existsSync(mdFile)) fs.writeFileSync(mdFile, "# Live benchmark: computer use vs WebMCP vs MCP, without and with taste feedback\n\nGenerated by `npm run bench:web` (eval/web-benchmark.ts). Newest run first.\n\n");
const prev = fs.readFileSync(mdFile, "utf8");
const [head, ...rest] = prev.split(/\n(?=## Run )/);
fs.writeFileSync(mdFile, [head.trimEnd() + "\n", md, ...rest].join("\n"));
console.log(md);
