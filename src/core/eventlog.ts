/**
 * Tool calls shared across processes. Claude Desktop / the Claude Code plugin run their own MCP process
 * (stdio), separate from the web server you have open in the browser. Every process appends its tool calls
 * to data/events/tool-calls.jsonl; the web server follows that file, so "Live protocol" shows calls from
 * any client, not only the ones that hit this process.
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./store.ts";

const FILE = () => path.join(DATA_DIR, "events", "tool-calls.jsonl");
const MAX_BYTES = 2_000_000;

export function logEvent(e: Record<string, unknown>) {
  try {
    const f = FILE();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (fs.existsSync(f) && fs.statSync(f).size > MAX_BYTES) fs.writeFileSync(f, ""); // keep it small; followers reset on shrink
    fs.appendFileSync(f, JSON.stringify({ ...e, pid: process.pid }) + "\n");
  } catch {
    // the live view is a nice-to-have; never fail a tool call because of it
  }
}

/** Calls `cb` for every event that another process appends from now on. */
export function followOtherProcesses(cb: (e: Record<string, unknown>) => void, intervalMs = 400) {
  const f = FILE();
  let offset = fs.existsSync(f) ? fs.statSync(f).size : 0;
  let rest = "";
  const timer = setInterval(() => {
    let size: number;
    try { size = fs.statSync(f).size; } catch { return; }
    if (size < offset) { offset = 0; rest = ""; }
    if (size === offset) return;
    const fd = fs.openSync(f, "r");
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    offset = size;
    const lines = (rest + buf.toString("utf8")).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.pid !== process.pid) cb(e);
      } catch {}
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
