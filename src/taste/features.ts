/**
 * Turns a listing's photo transcription into a sparse, interpretable feature vector.
 * Feature keys look like "style=mid-century" — the same keys appear in taste.md,
 * in the UI "taste bubbles", and in the agent's explanations.
 */
import type { Listing } from "../core/types.ts";

export type Features = Record<string, number>;

/** Attribute groups that describe a person's aesthetic across categories (transfer from Kommode -> sofa -> lamp). */
export const TRANSFERABLE = new Set(["style", "color", "material", "finish", "era", "vibe", "handles", "legs", "condition"]);

export function features(l: Listing): Features {
  const t = l.transcription;
  if (!t) return {};
  const f: Features = {
    [`style=${t.style}`]: 1,
    [`color=${t.color_family}`]: 1,
    [`material=${t.material}`]: 0.8,
    [`finish=${t.finish}`]: 0.7,
    [`era=${t.era}`]: 0.7,
    [`legs=${t.legs}`]: 0.7,
    [`handles=${t.handles}`]: 0.6,
    [`size=${t.size_class}`]: 0.6,
    [`condition=${t.condition}`]: 0.5,
  };
  if (t.drawers > 0 || l.category === "kommode") f[`drawers=${t.drawers <= 3 ? "few" : t.drawers <= 6 ? "some" : "many"}`] = 0.3;
  for (const v of t.vibe_tags) f[`vibe=${v}`] = 0.5;
  return f;
}

export const groupOf = (key: string) => key.split("=")[0];
export const valueOf = (key: string) => key.split("=")[1];

const GROUP_LABEL: Record<string, string> = {
  style: "Style", color: "Color", material: "Material", finish: "Finish", era: "Era", legs: "Legs",
  handles: "Handles", size: "Size", condition: "Condition", drawers: "Drawers", vibe: "Vibe",
};

export function label(key: string): string {
  const [g, v] = key.split("=");
  const pretty = v.replace(/-/g, " ");
  if (g === "legs") return v === "none" ? "no legs" : `${pretty} legs`;
  if (g === "handles" && v === "none") return "no handles";
  if (g === "handles") return v === "push-to-open" ? "handleless" : `${pretty} handles`;
  if (g === "size") return `${pretty} size`;
  if (g === "drawers") return `${pretty} drawers`;
  if (g === "condition") return `condition: ${pretty}`;
  if (g === "finish") return `${pretty} finish`;
  if (g === "era") return v === "contemporary" ? "contemporary" : `${pretty}`;
  return pretty;
}

export const groupLabel = (g: string) => GROUP_LABEL[g] ?? g;

export function jaccard(a: Features, b: Features): number {
  const ka = Object.keys(a), kb = new Set(Object.keys(b));
  const inter = ka.filter((k) => kb.has(k)).length;
  return inter / (ka.length + kb.size - inter || 1);
}

/** All feature keys present in the catalog (used to validate agent-provided prefer/avoid keys). */
export function vocabulary(listings: Listing[]): string[] {
  const s = new Set<string>();
  for (const l of listings) for (const k of Object.keys(features(l))) s.add(k);
  return [...s].sort();
}
