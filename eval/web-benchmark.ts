/**
 * Live benchmark: the same shopping task, done three ways by the same Claude model, each with and without the taste step.
 *
 *   approaches: 1. computer use    - screenshots of the human website + mouse/keyboard (computer_toolset_20260801)
 *               2. WebMCP          - the tools the same website registers on document.modelContext
 *               3. MCP             - the agent-native MCP server over the structured database (stdio)
 *   taste step: off - just the task
 *               on  - plus what the taste engine learned from one short board session (set up on /benchmark → Taste step);
 *                     approaches 1-2 get it as text, the MCP agent can also call get_recommendations on that session
 *
 *   ANTHROPIC_API_KEY=... npm run bench:web                                  # 3 approaches × 2, 1 trial each
 *   npm run bench:web -- --modes webmcp,mcp --taste on --trials 3 --model claude-haiku-5-5
 *
 * Every run ends with a top 3, scored against the user's ground truth (/benchmark → Ground truth): nDCG@3,
 * picks in the user's top 10, rank of the best pick. Writes eval/results/taste-benchmark-<timestamp>.json
 * (shown on /benchmark → Results) and prepends a table to eval/web-benchmark.md.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import puppeteer, { type Browser, type KeyInput, type Page } from "puppeteer-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApp } from "../src/web/server.ts";
import { allListings } from "../src/core/db.ts";
import { GT_TASK, scorePicks, state as gtStatus } from "../src/benchmark/groundtruth.ts";
import { loadConfig, tasteSummary } from "../src/benchmark/lab.ts";
import { ROOT } from "../src/core/store.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const MODES = arg("--modes", "cu,webmcp,mcp").split(",") as Mode[];
const TASTES = arg("--taste", "off,on").split(",").map((t) => t === "on");
const TRIALS = Number(arg("--trials", "1"));
const MODEL = arg("--model", "claude-haiku-5-5");
const MAX_STEPS = Number(arg("--max-steps", "40"));
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const VIEW = { width: 1280, height: 800 };
// Estimated USD per 1M tokens (Claude Haiku 5.5, prompts <= 100K tokens). Cache writes 1.25x, cache reads 0.1x of input.
const PRICE: Record<string, { in: number; out: number }> = { "claude-haiku-5-5": { in: 0.1, out: 0.5 }, "claude-sonnet-5-5": { in: 2, out: 10 }, "claude-opus-5-5": { in: 4, out: 20 } };

type Mode = "cu" | "webmcp" | "mcp";
const MODE_LABEL: Record<Mode, string> = { cu: "Computer use (screenshots)", webmcp: "Browser + WebMCP tools", mcp: "Agent-native DB + MCP" };

const TASK = `${GT_TASK} Schau dir die Angebote auf KleinKram an und such mir die drei besten heraus. Antworte am Ende mit genau einer Zeile im Format "TOP3: <id>, <id>, <id>" (beste zuerst; die Listing-ID, auf der Anzeigenseite als Anzeigen-ID zu sehen).`;

const SYSTEM: Record<Mode, string> = {
  cu: "You operate a web browser with the computer tools. The screen shows only the KleinKram website (a second-hand marketplace in Munich); there is no address bar or other app. Act autonomously: do not ask the user questions.",
  webmcp: "You operate the KleinKram website (a second-hand marketplace in Munich) that is open in a browser, through the tools the page exposes via WebMCP. Act autonomously: do not ask the user questions.",
  mcp: "You shop on KleinKram (a second-hand marketplace in Munich) through its MCP tools. Act autonomously: do not ask the user questions.",
};

function taskFor(mode: Mode, taste: boolean): string {
  if (!taste) return TASK;
  const sid = loadConfig().taste_session_id!;
  const t = tasteSummary(sid);
  const learned = `Was ich über deinen Geschmack weiß (aus einer kurzen Swipe-Session, ${t.reactions} Reaktionen): ${t.text}`;
  return mode === "mcp"
    ? `${TASK}\n\n${learned}\nDie Swipe-Session hat die session_id "${sid}"; get_recommendations rankt Angebote nach diesem gelernten Geschmack.`
    : `${TASK}\n\n${learned}`;
}

/** Listing ids from the final answer: the TOP3 line if present, else anything that looks like an id. */
function parsePicks(answer: string): string[] {
  const line = answer.match(/TOP3:([^\n]*)/i)?.[1] ?? answer;
  const ids = [...line.matchAll(/(?:ka-)?(\d{9,11})/g)].map((m) => `ka-${m[1]}`);
  return [...new Set(ids)].filter((id) => allListings().some((l) => l.id === id)).slice(0, 3);
}

// ---------------- shared agent loop ----------------
const client = new Anthropic();

interface Run {
  mode: Mode; taste: boolean; trial: number; model: string; picks: string[]; answer: string;
  seconds: number; api_calls: number; tool_calls: number; screenshots: number;
  tokens: { input: number; output: number; cache_write: number; cache_read: number }; usd: number; stopped: string; trace: string[];
}

type Executor = (block: Anthropic.ToolUseBlock) => Promise<Anthropic.ToolResultBlockParam>;

async function agentLoop(mode: Mode, taste: boolean, trial: number, tools: unknown[], execute: Executor): Promise<Omit<Run, "picks">> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: taskFor(mode, taste) }];
  const tokens = { input: 0, output: 0, cache_write: 0, cache_read: 0 };
  const trace: string[] = [];
  let api = 0, toolCalls = 0, screenshots = 0, answer = "", stopped = "max_steps";
  const t0 = performance.now();
  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 8000,
      system: SYSTEM[mode],
      tools: tools as Anthropic.ToolUnion[],
      messages,
      cache_control: { type: "ephemeral" },
    } as Anthropic.MessageCreateParamsNonStreaming);
    api++;
    tokens.input += res.usage.input_tokens;
    tokens.output += res.usage.output_tokens;
    tokens.cache_write += res.usage.cache_creation_input_tokens ?? 0;
    tokens.cache_read += res.usage.cache_read_input_tokens ?? 0;
    messages.push({ role: "assistant", content: res.content });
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
      try {
        results.push(await execute(u));
      } catch (e: any) {
        failed = mode === "cu";
        results.push(withToolset(u, { type: "tool_result", tool_use_id: u.id, is_error: true, content: String(e?.message ?? e).slice(0, 500) }));
      }
    }
    messages.push({ role: "user", content: results });
  }
  const p = PRICE[MODEL] ?? PRICE["claude-haiku-5-5"];
  const usd = (tokens.input * p.in + tokens.cache_write * p.in * 1.25 + tokens.cache_read * p.in * 0.1 + tokens.output * p.out) / 1e6;
  return { mode, taste, trial, model: MODEL, answer: answer.slice(0, 1500), seconds: +((performance.now() - t0) / 1000).toFixed(1), api_calls: api, tool_calls: toolCalls, screenshots, tokens, usd: +usd.toFixed(4), stopped, trace };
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
const MCP_TOOLS = new Set(["search_listings", "get_listing", "list_attributes"]);
const MCP_TASTE_TOOLS = new Set([...MCP_TOOLS, "get_recommendations"]);
async function mcpClient(taste: boolean) {
  const c = new Client({ name: "web-benchmark", version: "0.1.0" });
  await c.connect(new StdioClientTransport({ command: path.join(ROOT, "node_modules", ".bin", "tsx"), args: [path.join(ROOT, "src", "mcp", "stdio.ts")], env: { ...process.env, TASTE_NO_WEB: "1" } as Record<string, string>, stderr: "ignore" }));
  const allowed = taste ? MCP_TASTE_TOOLS : MCP_TOOLS;
  const tools = (await c.listTools()).tools.filter((t) => allowed.has(t.name)).map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  const exec: Executor = async (u) => {
    const r: any = await c.callTool({ name: u.name, arguments: u.input as Record<string, unknown> });
    const text = (r.content ?? []).filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
    return { type: "tool_result", tool_use_id: u.id, content: text.slice(0, 20000) || "(empty)", ...(r.isError ? { is_error: true } : {}) };
  };
  return { c, tools, exec };
}

// ---------------- main ----------------
const server = createApp().listen(0);
await new Promise((r) => server.once("listening", r));
const ORIGIN = `http://localhost:${(server.address() as AddressInfo).port}`;
const gtState = gtStatus();
if (!gtState.ranking.length) console.error("warning: no ground truth yet (/benchmark → Ground truth); runs are recorded and scored later on the Results tab.");
if (TASTES.includes(true) && !loadConfig().taste_session_id) { console.error("error: no taste session (/benchmark → Taste step). Run with --taste off, or do the taste step first."); process.exit(1); }
console.error(`benchmark site: ${ORIGIN} · model ${MODEL} · modes ${MODES.join(", ")} · taste ${TASTES.map((t) => (t ? "on" : "off")).join("/")} · ${TRIALS} trial(s) · ground truth: ${gtState.ranking.length} ranked listings`);

let browser: Browser | null = null;
const runs: Run[] = [];
try {
  for (let trial = 1; trial <= TRIALS; trial++) {
    for (const taste of TASTES) {
      for (const mode of MODES) {
        let base: Omit<Run, "picks">;
        if (mode === "mcp") {
          const { c, tools, exec } = await mcpClient(taste);
          try { base = await agentLoop(mode, taste, trial, tools, exec); } finally { await c.close(); }
        } else {
          browser ??= await puppeteer.launch({ executablePath: CHROME, headless: true, defaultViewport: VIEW });
          const page = await browser.newPage();
          // Computer use gets a page without WebMCP tools; the WebMCP agent gets the same page with them.
          await page.goto(`${ORIGIN}/?nohood${mode === "cu" ? "&nowebmcp" : ""}`, { waitUntil: "domcontentloaded" });
          await page.waitForFunction(() => (window as any).__webmcpReady && document.querySelectorAll("#results a.ad").length > 0);
          const tools = mode === "cu" ? [{ type: "computer_toolset_20260801" }] : await webmcpTools(page);
          try { base = await agentLoop(mode, taste, trial, tools, mode === "cu" ? computerExecutor(page) : webmcpExecutor(page, ORIGIN)); } finally { await page.close(); }
        }
        const run: Run = { ...base, picks: parsePicks(base.answer) };
        runs.push(run);
        const sc = scorePicks(run.picks);
        console.error(`[${mode} taste=${taste ? "on" : "off"} #${trial}] picks=${run.picks.join(",") || "–"} nDCG@3=${sc.ndcg3 ?? "n/a"} ${run.seconds}s ${run.api_calls} calls ${run.tool_calls} tools $${run.usd} (${run.stopped})`);
      }
    }
  }
} finally {
  await browser?.close();
  server.close();
}

// ---------------- report ----------------
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
fs.mkdirSync(path.join(HERE, "results"), { recursive: true });
const tasteInfo = TASTES.includes(true) ? { session_id: loadConfig().taste_session_id, ...tasteSummary(loadConfig().taste_session_id!) } : null;
fs.writeFileSync(path.join(HERE, "results", `taste-benchmark-${stamp}.json`), JSON.stringify({ task: TASK, model: MODEL, taste: tasteInfo, runs }, null, 2));
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const cell = (m: Mode, taste: boolean) => {
  const r = runs.filter((x) => x.mode === m && x.taste === taste);
  if (!r.length) return "–";
  const sc = r.map((x) => scorePicks(x.picks));
  return `${avg(sc.map((x) => x.ndcg3 ?? 0)).toFixed(2)} · ${avg(r.map((x) => x.seconds)).toFixed(0)} s · $${avg(r.map((x) => x.usd)).toFixed(3)}`;
};
const md = [
  `## Run ${stamp} · ${MODEL} · ${TRIALS} trial(s) per cell`,
  "",
  `Task: ${GT_TASK} Ground truth: ${gtStatus().ranking.length} ranked listings.${tasteInfo ? ` Taste step: ${tasteInfo.reactions} reactions (“${tasteInfo.text}”).` : ""}`,
  "",
  "Each cell: nDCG@3 against the ground truth · time per run · estimated cost per run.",
  "",
  "| Approach | Without taste | With taste step |",
  "|---|---|---|",
  ...MODES.map((m) => `| ${MODE_LABEL[m]} | ${cell(m, false)} | ${cell(m, true)} |`),
  "",
  "Scores are as of this run; /benchmark → Results recomputes them from the current ground truth.",
  "",
].join("\n");
const mdFile = path.join(HERE, "web-benchmark.md");
if (!fs.existsSync(mdFile)) fs.writeFileSync(mdFile, "# Live benchmark: computer use vs WebMCP vs MCP, with and without the taste step\n\nGenerated by `npm run bench:web` (eval/web-benchmark.ts). Newest run first.\n\n");
const prev = fs.readFileSync(mdFile, "utf8");
const [head, ...rest] = prev.split(/\n(?=## Run )/);
fs.writeFileSync(mdFile, [head.trimEnd() + "\n", md, ...rest].join("\n"));
console.log(md);
