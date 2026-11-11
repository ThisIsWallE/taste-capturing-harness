/**
 * Core data model of the agent-first shopping database.
 *
 * A listing is what a marketplace already has (title, price, photos, free text)
 * PLUS a machine-readable `transcription` of the photos, produced by a vision
 * model. The transcription is what makes "taste" computable: it turns pixels
 * into a small set of interpretable attributes we can learn preferences over.
 */

export const STYLES = [
  "mid-century",
  "scandinavian",
  "industrial",
  "antique-baroque",
  "shabby-chic",
  "modern-minimal",
  "art-deco",
  "bauhaus",
  "basic-flatpack",
  "boho-rattan",
] as const;
export type Style = (typeof STYLES)[number];

export const COLOR_FAMILIES = [
  "white",
  "black",
  "grey",
  "light-wood",
  "dark-wood",
  "pastel",
  "bold-color",
] as const;
export type ColorFamily = (typeof COLOR_FAMILIES)[number];

export const MATERIALS = ["solid-wood", "veneer", "particle-board", "metal", "rattan", "lacquer", "glass", "fabric", "stone-ceramic"] as const;
export type Material = (typeof MATERIALS)[number];

export const FINISHES = ["matte", "glossy", "oiled", "painted", "distressed"] as const;
export type Finish = (typeof FINISHES)[number];

export const ERAS = ["antique", "1950s-60s", "1970s-80s", "contemporary"] as const;
export type Era = (typeof ERAS)[number];

export const LEGS = ["tapered", "plinth", "hairpin", "carved", "metal-frame", "none"] as const;
export type Legs = (typeof LEGS)[number];

export const HANDLES = ["knobs", "bar-pulls", "cut-out", "ornate-brass", "push-to-open", "leather-tabs", "none"] as const;
export type Handles = (typeof HANDLES)[number];

export const SIZE_CLASSES = ["small", "medium", "large"] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number];

export const CONDITIONS = ["like-new", "good", "used", "needs-work"] as const;
export type Condition = (typeof CONDITIONS)[number];

export const VIBES = [
  "warm",
  "minimal",
  "cozy",
  "playful",
  "elegant",
  "raw",
  "retro",
  "romantic",
  "statement",
  "practical",
] as const;
export type Vibe = (typeof VIBES)[number];

/** Structured description of the product photo(s). Produced by scripts/transcribe.ts (Claude vision) or the seed generator. */
export interface Transcription {
  /** One sentence, what a human would say looking at the photo. */
  summary: string;
  style: Style;
  primary_color: string; // hex, e.g. "#c8a27a"
  color_family: ColorFamily;
  material: Material;
  finish: Finish;
  era: Era;
  legs: Legs;
  handles: Handles;
  drawers: number;
  width_cm_est: number;
  height_cm_est: number;
  size_class: SizeClass;
  condition: Condition;
  vibe_tags: Vibe[];
  photo_quality: "good" | "ok" | "poor";
}

export interface Listing {
  id: string;
  source: "synthetic" | "kleinanzeigen";
  url: string;
  title: string;
  description: string;
  price_eur: number | null;
  price_type: "fixed" | "VB" | "free";
  location: string;
  posted_at: string; // ISO date
  category: string; // "kommode" | "lampe" | "couchtisch" | "beistelltisch" | "teppich"
  images: string[]; // absolute URLs or paths served by the web server (/images/...)
  transcription: Transcription | null;
  /** Set by scripts/transcribe.ts when the photo shows no item for sale (service ads etc.); never shown to the agent. */
  not_a_product?: boolean;
}

export type Signal = "love" | "like" | "dislike" | "skip";

export interface FeedbackEvent {
  listing_id: string;
  signal: Signal;
  /** Feature keys the user explicitly blamed/praised, e.g. ["color_family=white"]. Critique-style feedback. */
  reasons?: string[];
  at: string;
}

export interface Constraints {
  max_price?: number;
  min_price?: number;
  max_width_cm?: number;
  max_height_cm?: number;
  location?: string;
  exclude_conditions?: Condition[];
}
