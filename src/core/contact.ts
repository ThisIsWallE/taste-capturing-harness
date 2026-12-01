/**
 * Messages to sellers. The demo never contacts anyone on Kleinanzeigen: messages are appended to
 * data/messages/messages.jsonl, where the benchmark checks which listing an agent contacted.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getListing } from "./db.ts";
import { DATA_DIR } from "./store.ts";

export interface SellerMessage {
  id: string;
  at: string;
  listing_id: string;
  name: string;
  message: string;
  via: "web" | "mcp" | "webmcp";
}

const FILE = () => path.join(DATA_DIR, "messages", "messages.jsonl");

export function sendMessage(input: { listing_id: string; name?: string; message: string; via: SellerMessage["via"] }): SellerMessage {
  if (!getListing(input.listing_id)) throw new Error(`No listing ${input.listing_id}`);
  if (!input.message?.trim()) throw new Error("Message is empty");
  if (input.message.length > 4000 || (input.name?.length ?? 0) > 100) throw new Error("Message or name is too long");
  const m: SellerMessage = { id: randomUUID(), at: new Date().toISOString(), listing_id: input.listing_id, name: input.name?.trim() || "Anonym", message: input.message.trim(), via: input.via };
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.appendFileSync(FILE(), JSON.stringify(m) + "\n");
  return m;
}

export function listMessages(since?: string): SellerMessage[] {
  try {
    return fs.readFileSync(FILE(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SellerMessage).filter((m) => !since || m.at >= since);
  } catch {
    return [];
  }
}

/** Deterministic fake seller per listing (the real seller's name is never scraped). */
export function sellerFor(listingId: string) {
  const names = ["Anna", "Markus", "Sabine", "Tobias", "Lena", "Florian", "Julia", "Stefan", "Katrin", "Michael", "Sophie", "Andreas"];
  let h = 0;
  for (const c of listingId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { name: `${names[h % names.length]} ${String.fromCharCode(65 + ((h >>> 4) % 26))}.`, since: 2012 + (h % 13), responds: ["meist innerhalb einer Stunde", "innerhalb eines Tages", "meist innerhalb weniger Stunden"][h % 3], rating: ["TOP Zufriedenheit", "Sehr freundlich", "Zuverlässig"][(h >>> 2) % 3] };
}
