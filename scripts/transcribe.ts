/**
 * "Automatic transcription of pictures": Claude looks at each listing photo and returns the structured
 * attributes the taste engine learns over (style, color, material, finish, era, legs, handles, size, ...).
 *
 *   ANTHROPIC_API_KEY=... npm run transcribe              # all listings with transcription == null
 *   npm run transcribe -- --limit 20 --force               # re-transcribe (e.g. after changing the schema)
 *
 * Uses structured outputs so every answer validates against the schema in src/core/types.ts.
 */
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { DATA_DIR, readJson, writeJson } from "../src/core/store.ts";
import { COLOR_FAMILIES, CONDITIONS, ERAS, FINISHES, HANDLES, LEGS, MATERIALS, SIZE_CLASSES, STYLES, VIBES, type Listing } from "../src/core/types.ts";

const MODEL = process.env.TRANSCRIBE_MODEL ?? "claude-haiku-5-5";
const args = process.argv.slice(2);
const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : Infinity;
const force = args.includes("--force");
const CONCURRENCY = 4;

const TranscriptionSchema = z.object({
  is_product_photo: z.boolean().describe("false if the photo does not show the item for sale (e.g. a 'wanted' ad, only handles, a placeholder)"),
  summary: z.string().describe("One English sentence describing what is visible, as a shopper would"),
  style: z.enum(STYLES),
  primary_color: z.string().describe("Dominant color of the item as hex, e.g. #a0643a"),
  color_family: z.enum(COLOR_FAMILIES),
  material: z.enum(MATERIALS),
  finish: z.enum(FINISHES),
  era: z.enum(ERAS),
  legs: z.enum(LEGS),
  handles: z.enum(HANDLES),
  drawers: z.number().int().describe("Visible number of drawers (0 if none)"),
  width_cm_est: z.number().int().describe("Estimated width in cm (use the listing text if it states dimensions)"),
  height_cm_est: z.number().int(),
  size_class: z.enum(SIZE_CLASSES).describe("small < 70cm wide, large > 110cm"),
  condition: z.enum(CONDITIONS),
  vibe_tags: z.array(z.enum(VIBES)).describe("1-3 tags"),
  photo_quality: z.enum(["good", "ok", "poor"]),
});

const client = new Anthropic();

async function imageBlock(src: string): Promise<Anthropic.ImageBlockParam> {
  if (/^https?:/.test(src)) return { type: "image", source: { type: "url", url: src } };
  const file = path.join(DATA_DIR, src.replace(/^\//, ""));
  const ext = path.extname(file).toLowerCase();
  const media_type = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  return { type: "image", source: { type: "base64", media_type, data: fs.readFileSync(file).toString("base64") } };
}

async function transcribe(l: Listing) {
  const usable = l.images.filter((s) => !s.endsWith(".svg"));
  // Prefer local copies: the remote URL is usually the same photo, and URL sources are refused from restricted networks.
  const local = usable.filter((s) => !/^https?:/.test(s));
  const imgs = (local.length ? local : usable).slice(0, 2);
  if (!imgs.length) return null;
  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: "low", format: zodOutputFormat(TranscriptionSchema) },
    messages: [
      {
        role: "user",
        content: [
          ...(await Promise.all(imgs.map(imageBlock))),
          {
            type: "text",
            text: `This is a second-hand marketplace listing (category: ${l.category}).\nTitle: ${l.title}\nDescription: ${l.description.slice(0, 1500)}\n\nTranscribe what the photo shows into the schema. Judge style/color/material from the photo, not the title; use the text only for dimensions and condition hints. Pick the closest enum value even if imperfect. For items without drawers or handles (lamps, rugs, tables) use drawers=0 and handles=none; for rugs use legs=none and give width/length as width_cm_est/height_cm_est; for lamps height_cm_est is the lamp height.`,
          },
        ],
      },
    ],
  });
  if (response.stop_reason === "refusal") return null;
  return response.parsed_output;
}

const dbFile = path.join(DATA_DIR, "listings.json");
const db = readJson<Listing[]>(dbFile, []);
const todo = db.filter((l) => (force || (!l.transcription && !l.not_a_product)) && l.images.some((s) => !s.endsWith(".svg"))).slice(0, limit);
console.error(`Transcribing ${todo.length} listings with ${MODEL} …`);

let done = 0;
async function worker(queue: Listing[]) {
  for (let l = queue.shift(); l; l = queue.shift()) {
    try {
      const t = await transcribe(l);
      if (t && t.is_product_photo) {
        const { is_product_photo, ...rest } = t;
        l.transcription = rest;
        delete l.not_a_product;
      } else if (t) l.not_a_product = true; // reviewed: the photo shows no item for sale (e.g. a service ad)
      console.error(`[${++done}/${todo.length}] ${l.id} ${t ? `${t.style} · ${t.color_family}${t.is_product_photo ? "" : " (not a product photo, skipped)"}` : "–"}`);
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) {
        console.error("rate limited, retrying later", l.id);
        queue.push(l);
        await new Promise((r) => setTimeout(r, 10_000));
      } else if (e instanceof Anthropic.APIError) console.error("API error", l.id, e.status, e.message);
      else throw e;
    }
    if (done % 10 === 0) writeJson(dbFile, db);
  }
}
const queue = [...todo];
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(queue)));
writeJson(dbFile, db);
console.error("done");
