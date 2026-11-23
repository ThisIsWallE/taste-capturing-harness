/** File-based persistence. Everything lives in TASTE_DATA_DIR (default ./data) so it is inspectable. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = process.env.TASTE_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DATA_DIR = process.env.TASTE_DATA_DIR ?? path.join(ROOT, "data");
export const PROFILE_DIR = process.env.TASTE_PROFILE_DIR ?? path.join(DATA_DIR, "profile");
export const SESSION_DIR = path.join(DATA_DIR, "sessions");

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function writeText(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
