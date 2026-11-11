/**
 * Live progress of a running benchmark, for the "under the hood" view on /benchmark.
 * eval/web-benchmark.ts writes data/benchmark/live.json after every step (and a browser snapshot per cell to
 * data/benchmark/live/<cell>.jpg); the web server serves both, the page polls them.
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, readJson } from "../core/store.ts";

export type CellStatus = "queued" | "call 1" | "feedback" | "call 2" | "done" | "error";
export interface LiveCell {
  key: string; set: string; label: string; mode: string; trial: number; status: CellStatus;
  steps: number; tool_calls: number; seconds: number; usd: number; tokens: number;
  recent: { t: string; name: string; detail: string; error?: boolean }[];
  picks1?: string[]; picks2?: string[]; ndcg1?: number | null; ndcg2?: number | null;
  reactions?: { listing_id: string; signal: string; title: string }[];
  shot?: number; error?: string; started_at?: string; finished_at?: string;
}
export interface LiveState {
  run_id: string | null; model?: string; started_at?: string; finished_at?: string; seed?: number; trials?: number;
  sets?: { key: string; label: string }[]; modes?: string[]; cells: LiveCell[]; log: { t: string; text: string }[];
}

export const LIVE_DIR = path.join(DATA_DIR, "benchmark", "live");
const FILE = path.join(DATA_DIR, "benchmark", "live.json");
export const shotName = (key: string) => key.replace(/[^a-z0-9-]/gi, "-") + ".jpg";

export function readLive(): LiveState {
  return readJson<LiveState>(FILE, { run_id: null, cells: [], log: [] });
}

/** Writer used by the benchmark. Writes are cheap (small JSON) and atomic (tmp + rename). */
export class LiveWriter {
  state: LiveState;
  constructor(init: Omit<LiveState, "cells" | "log" | "run_id"> & { cells: LiveCell[] }) {
    fs.mkdirSync(LIVE_DIR, { recursive: true });
    for (const f of fs.readdirSync(LIVE_DIR)) if (f.endsWith(".jpg")) fs.rmSync(path.join(LIVE_DIR, f), { force: true });
    this.state = { run_id: new Date().toISOString(), log: [], ...init };
    this.flush();
  }
  cell(key: string) { return this.state.cells.find((c) => c.key === key)!; }
  event(text: string) {
    this.state.log.push({ t: new Date().toISOString(), text });
    if (this.state.log.length > 300) this.state.log.shift();
    this.flush();
  }
  flush() {
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, FILE);
  }
}
