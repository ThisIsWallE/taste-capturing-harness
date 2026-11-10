/**
 * Procedural "product photo" renderer for synthetic Kommoden.
 * The picture is drawn FROM the transcription attributes, so what the user sees
 * (style, wood tone, legs, handles, size) is exactly what the taste engine learns over.
 * Real scraped listings replace these with real photos + a vision transcription.
 */
import type { Transcription } from "../src/core/types.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function shade(hex: string, amt: number): string {
  const n = parseInt(hex.slice(1), 16);
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v + amt * 255)));
  const r = c((n >> 16) & 255), g = c((n >> 8) & 255), b = c(n & 255);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

const WALLS = ["#efe9e1", "#e7e4de", "#dfe3e6", "#f3efe7", "#e9e2d6", "#d9dcd3", "#ece6ea", "#e3ddd2"];
const FLOORS = ["#b89a78", "#9c8468", "#c9c2b6", "#8f7f6f", "#d2c3a8", "#a7a49d", "#7d6a58"];

export function renderKommodeSvg(t: Transcription, seed: number): string {
  const r = rng(seed);
  const W = 400, H = 300;
  const wall = WALLS[Math.floor(r() * WALLS.length)];
  const floor = FLOORS[Math.floor(r() * FLOORS.length)];
  const horizon = 205 + Math.floor(r() * 25);

  // body dimensions from size estimate
  const bw = Math.max(110, Math.min(300, t.width_cm_est * 2.1));
  const legH = t.legs === "plinth" ? 8 : t.legs === "none" ? 0 : t.legs === "carved" ? 18 : t.legs === "hairpin" ? 34 : 26;
  const bh = Math.max(70, Math.min(190, t.height_cm_est * 1.65)) - legH;
  const x0 = (W - bw) / 2 + (r() - 0.5) * 30;
  const groundY = horizon + 40 + r() * 20;
  const y0 = groundY - legH - bh;
  const body = t.primary_color;
  const dark = shade(body, -0.18);
  const light = shade(body, 0.1);
  const glossy = t.finish === "glossy";
  const parts: string[] = [];

  parts.push(`<rect width="${W}" height="${H}" fill="${wall}"/>`);
  parts.push(`<rect y="${horizon}" width="${W}" height="${H - horizon}" fill="${floor}"/>`);
  parts.push(`<rect y="${horizon}" width="${W}" height="3" fill="${shade(wall, -0.12)}"/>`);
  // shadow
  parts.push(`<ellipse cx="${x0 + bw / 2}" cy="${groundY + 2}" rx="${bw / 1.8}" ry="7" fill="#000" opacity="0.16"/>`);
  // optional props (amateur Kleinanzeigen photo vibes)
  if (r() < 0.35) parts.push(`<rect x="${W - 70}" y="${30 + r() * 30}" width="44" height="58" fill="${shade(wall, -0.06)}" stroke="${shade(wall, -0.2)}" stroke-width="3"/>`);
  if (r() < 0.2) parts.push(`<rect x="${10 + r() * 20}" y="${horizon - 120}" width="8" height="${120 + 40}" fill="${shade(wall, -0.15)}" opacity="0.6"/>`);

  // legs
  const legColor = t.legs === "metal-frame" || t.legs === "hairpin" ? "#2b2b2b" : dark;
  const legPos = [x0 + 12, x0 + bw - 12];
  if (t.legs === "tapered") {
    for (const lx of legPos) parts.push(`<polygon points="${lx - 5},${groundY - legH} ${lx + 5},${groundY - legH} ${lx + (lx < x0 + bw / 2 ? -1 : 3)},${groundY} ${lx + (lx < x0 + bw / 2 ? -5 : 0)},${groundY}" fill="${legColor}"/>`);
  } else if (t.legs === "hairpin") {
    for (const lx of legPos) parts.push(`<path d="M${lx - 6} ${groundY - legH} L${lx - 2} ${groundY} L${lx + 2} ${groundY - legH}" stroke="${legColor}" stroke-width="2.5" fill="none"/>`);
  } else if (t.legs === "carved") {
    for (const lx of legPos) parts.push(`<path d="M${lx - 8} ${groundY - legH} q 2 10 -3 ${legH} h 12 q -4 -8 3 -${legH} z" fill="${legColor}"/>`);
  } else if (t.legs === "metal-frame") {
    parts.push(`<rect x="${x0 + 4}" y="${groundY - legH}" width="${bw - 8}" height="4" fill="${legColor}"/>`);
    for (const lx of legPos) parts.push(`<rect x="${lx - 2}" y="${groundY - legH}" width="4" height="${legH}" fill="${legColor}"/>`);
  } else if (t.legs === "plinth") {
    parts.push(`<rect x="${x0 + 6}" y="${groundY - legH}" width="${bw - 12}" height="${legH}" fill="${shade(body, -0.3)}"/>`);
  }

  // body
  const rx = t.style === "art-deco" ? 14 : t.style === "modern-minimal" || t.style === "basic-flatpack" ? 1 : 3;
  parts.push(`<rect x="${x0}" y="${y0}" width="${bw}" height="${bh}" rx="${rx}" fill="${body}" stroke="${dark}" stroke-width="2"/>`);
  if (t.style === "antique-baroque") {
    parts.push(`<path d="M${x0 - 6} ${y0} h ${bw + 12} v 8 h -${bw + 12} z" fill="${dark}"/>`);
    parts.push(`<path d="M${x0 + bw * 0.3} ${y0} q ${bw * 0.2} -18 ${bw * 0.4} 0 z" fill="${dark}"/>`);
  } else if (t.style === "mid-century" || t.style === "scandinavian") {
    parts.push(`<rect x="${x0 - 3}" y="${y0 - 5}" width="${bw + 6}" height="7" rx="2" fill="${dark}"/>`);
  } else if (t.style === "industrial") {
    parts.push(`<rect x="${x0}" y="${y0}" width="${bw}" height="${bh}" fill="none" stroke="#2b2b2b" stroke-width="5"/>`);
  }

  // wood grain / rattan texture
  if (t.material === "solid-wood" || t.material === "veneer") {
    for (let i = 0; i < 9; i++) {
      const gy = y0 + 6 + r() * (bh - 12);
      parts.push(`<path d="M${x0 + 4} ${gy} q ${bw / 2} ${(r() - 0.5) * 8} ${bw - 8} 0" stroke="${dark}" stroke-width="0.8" fill="none" opacity="0.35"/>`);
    }
  }

  // drawers: grid layout
  const n = Math.max(1, Math.min(9, t.drawers));
  const cols = bw > 200 && n >= 4 ? (n % 3 === 0 && n >= 6 ? 3 : 2) : 1;
  const rows = Math.ceil(n / cols);
  const pad = 8;
  const dw = (bw - pad * (cols + 1)) / cols;
  const dh = (bh - pad * (rows + 1)) / rows;
  let idx = 0;
  for (let ri = 0; ri < rows; ri++) {
    for (let ci = 0; ci < cols && idx < n; ci++, idx++) {
      const dx = x0 + pad + ci * (dw + pad);
      const dy = y0 + pad + ri * (dh + pad);
      const front = t.material === "rattan" ? "url(#rattan)" : idx % 2 && t.style === "boho-rattan" ? light : body;
      parts.push(`<rect x="${dx}" y="${dy}" width="${dw}" height="${dh}" rx="${Math.min(rx, 6)}" fill="${front}" stroke="${dark}" stroke-width="1.4"/>`);
      if (t.style === "antique-baroque") parts.push(`<rect x="${dx + 5}" y="${dy + 5}" width="${dw - 10}" height="${dh - 10}" rx="4" fill="none" stroke="${dark}" stroke-width="1"/>`);
      const hx = dx + dw / 2, hy = dy + dh / 2;
      switch (t.handles) {
        case "knobs":
          if (dw > 90) {
            parts.push(`<circle cx="${dx + dw * 0.25}" cy="${hy}" r="4" fill="${shade(body, -0.35)}"/>`);
            parts.push(`<circle cx="${dx + dw * 0.75}" cy="${hy}" r="4" fill="${shade(body, -0.35)}"/>`);
          } else parts.push(`<circle cx="${hx}" cy="${hy}" r="4" fill="${shade(body, -0.35)}"/>`);
          break;
        case "bar-pulls":
          parts.push(`<rect x="${hx - dw * 0.2}" y="${hy - 2}" width="${dw * 0.4}" height="4" rx="2" fill="#3a3a3a"/>`);
          break;
        case "cut-out":
          parts.push(`<rect x="${hx - 14}" y="${dy + 2}" width="28" height="7" rx="3.5" fill="${shade(body, -0.4)}"/>`);
          break;
        case "ornate-brass":
          parts.push(`<path d="M${hx - 12} ${hy} q 12 10 24 0" stroke="#b8892f" stroke-width="3" fill="none"/><circle cx="${hx - 12}" cy="${hy}" r="3" fill="#d4a940"/><circle cx="${hx + 12}" cy="${hy}" r="3" fill="#d4a940"/>`);
          break;
        case "leather-tabs":
          parts.push(`<rect x="${hx - 5}" y="${dy - 1}" width="10" height="12" rx="2" fill="#7a4a2a"/>`);
          break;
        case "push-to-open":
          break;
      }
    }
  }
  if (glossy) parts.push(`<rect x="${x0 + 6}" y="${y0 + 4}" width="${bw * 0.22}" height="${bh - 8}" fill="#fff" opacity="0.18"/>`);
  if (t.finish === "distressed" || t.condition === "needs-work") {
    for (let i = 0; i < 7; i++) {
      const sx = x0 + r() * bw, sy = y0 + r() * bh;
      parts.push(`<path d="M${sx} ${sy} l ${4 + r() * 10} ${r() * 3}" stroke="${shade(body, -0.45)}" stroke-width="1.2" opacity="0.6"/>`);
    }
  }
  // decor on top
  if (r() < 0.5) {
    const px = x0 + bw * (0.15 + r() * 0.6);
    const kind = r();
    if (kind < 0.4) parts.push(`<rect x="${px}" y="${y0 - 26}" width="16" height="22" rx="3" fill="#7fa37a"/><path d="M${px + 8} ${y0 - 26} q -14 -20 -4 -30 q 6 12 4 30 q 10 -18 16 -22 q -4 16 -16 22" fill="#5f8f5a"/>`);
    else if (kind < 0.7) parts.push(`<path d="M${px} ${y0 - 2} l 6 -26 h 14 l 6 26 z" fill="#f2ead8" stroke="#c9bfa8"/><rect x="${px + 11}" y="${y0 - 40}" width="4" height="14" fill="#444"/>`);
    else parts.push(`<rect x="${px}" y="${y0 - 14}" width="34" height="12" fill="#c55"/><rect x="${px + 3}" y="${y0 - 24}" width="28" height="10" fill="#4a6fa5"/>`);
  }
  const defs = `<defs><pattern id="rattan" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="${light}"/><path d="M0 4 h8 M4 0 v8" stroke="${dark}" stroke-width="1.2"/><circle cx="4" cy="4" r="1.6" fill="${body}"/></pattern></defs>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${defs}${parts.join("")}</svg>`;
}
