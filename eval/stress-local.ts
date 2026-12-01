/**
 * How much does running benchmark cells in parallel slow down the LOCAL part of a computer-use step
 * (screenshot, click, scroll, page load)? No API calls: each "agent" replays a fixed action loop.
 *
 *   npx tsx eval/stress-local.ts 1 8 16      # concurrency levels to compare
 */
import type { AddressInfo } from "node:net";
import puppeteer from "puppeteer-core";
import { createApp } from "../src/web/server.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const LEVELS = process.argv.slice(2).map(Number).filter(Boolean);
const STEPS = 12;

const server = createApp().listen(0);
await new Promise((r) => server.once("listening", r));
const ORIGIN = `http://localhost:${(server.address() as AddressInfo).port}`;

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];

for (const n of LEVELS) {
  const browsers = await Promise.all(Array.from({ length: n }, () => puppeteer.launch({ executablePath: CHROME, headless: true, defaultViewport: { width: 1280, height: 800 } })));
  const times: Record<string, number[]> = { screenshot: [], click_nav: [], scroll: [], back: [] };
  let timeouts = 0;
  const time = async (k: string, fn: () => Promise<unknown>) => { const t = performance.now(); try { await fn(); times[k].push(performance.now() - t); } catch { timeouts++; } };
  const t0 = performance.now();
  await Promise.all(browsers.map(async (b) => {
    const page = await b.newPage();
    await page.goto(`${ORIGIN}/shop?nohood&nowebmcp`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelectorAll("#results a.ad").length > 0);
    for (let i = 0; i < STEPS; i++) {
      await time("screenshot", () => page.screenshot({ type: "png", encoding: "base64" }));
      await time("click_nav", async () => {
        const ads = await page.$$("#results a.ad");
        await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8000 }), ads[i % ads.length].click()]);
      });
      await time("screenshot", () => page.screenshot({ type: "png", encoding: "base64" }));
      await time("scroll", () => page.mouse.wheel({ deltaY: 600 }));
      await time("back", async () => {
        await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8000 }), page.goBack()]);
        await page.waitForFunction(() => document.querySelectorAll("#results a.ad").length > 0, { timeout: 8000 });
      });
    }
  }));
  const wall = (performance.now() - t0) / 1000;
  await Promise.all(browsers.map((b) => b.close()));
  const row = Object.entries(times).map(([k, xs]) => xs.length ? `${k} p50 ${pct(xs, 0.5).toFixed(0)} / p90 ${pct(xs, 0.9).toFixed(0)} ms` : `${k} –`).join(" · ") + ` · timeouts ${timeouts}`;
  console.log(`${String(n).padStart(2)} parallel: ${row} · wall ${wall.toFixed(1)} s`);
}
server.close();
