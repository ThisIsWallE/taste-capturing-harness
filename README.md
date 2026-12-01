# Taste-capturing harness

**A shopping agent that learns what *you* like, on top of a second-hand marketplace rebuilt for agents.**

🔗 **Live demo: [taste-capturing-harness.vercel.app](https://taste-capturing-harness.vercel.app)**:
[story slides](https://taste-capturing-harness.vercel.app) ·
[the shop](https://taste-capturing-harness.vercel.app/shop) ·
[benchmark results](https://taste-capturing-harness.vercel.app/benchmark#results)

A study prototype. About 450 real Munich listings from a Kleinanzeigen-style marketplace (chests of drawers, lamps,
coffee and side tables, rugs) are rebuilt the way an agent would want them: one structured database in which every
product photo is transcribed into attributes. On top sits a **taste-capturing harness**: a swipe board that renders
inside Claude (an [MCP App](https://github.com/modelcontextprotocol/ext-apps)), learns your taste from a few reactions,
shows a moodboard, returns a top 3 with reasons, and remembers what it learned in `taste.md`.

| Human website | Agent website + "under the hood" |
|---|---|
| ![Human website](docs/img/human-site.jpg) | ![Agent website with the live protocol](docs/img/under-the-hood.jpg) |
| **Taste board (MCP App in Claude)** | **Top 3 + moodboard** |
| ![Swipe board](docs/img/board.jpg) | ![Results](docs/img/results.jpg) |

### In Claude

*"Please find me a nice lamp in Munich from Kleinkram! Not too expensive!"*: the whole flow runs inside the chat.

| 1 · Swipe until 5 likes | 2 · "Is this you?" moodboard |
|---|---|
| ![Swipe board in Claude](docs/img/claude-board.jpg) | ![Moodboard in Claude](docs/img/claude-moodboard.jpg) |
| **3 · Matches, best first: select your favourites** | **4 · Editable messages to the sellers** |
| ![Matches in Claude](docs/img/claude-matches.jpg) | ![Seller messages in Claude](docs/img/claude-messages.jpg) |

## Key result

> **Five quick reactions from the user make every agent pick better, and the agent-native database gets there 15× faster and 5.5× cheaper than computer use.**

![Benchmark takeaway](docs/img/benchmark-takeaway.jpg)

The live benchmark gives the same Claude model (Sonnet 5.5) four shopping tasks and three ways to reach the shop:
**computer use** on the human website, the same website through its **WebMCP** tools, and the **agent-native
database through MCP**. Each agent first answers without knowing the user (call 1). A simulated user then reacts
❤ / 👍 / 👎 to five of its suggestions, and the agent answers again (call 2). Every top 3 is scored with nDCG@3
against a ground truth: one person rated and sorted every listing in the four sets.

| Mean over 4 tasks | Quality without → with taste feedback (nDCG@3) | Time per task | Cost per task |
|---|---|---|---|
| Computer use (screenshots) | 0.33 → **0.56** | 261 s | $0.42 |
| Browser + WebMCP tools | 0.31 → **0.44** | 36 s | $0.25 |
| Agent-native DB + MCP | 0.22 → **0.40** | **17 s** | **$0.08** |

*Time and cost include both calls. This is one trial per task and approach, so individual tasks vary a lot: read the
averages as a direction, not a ranking. The story view at [/benchmark](https://taste-capturing-harness.vercel.app/benchmark#results)
walks through the results one takeaway per slide (← → or "Present" for full screen); "Details" has every number.*

In a separate offline evaluation with simulated shoppers (6 personas with hidden taste × 5 seeds), the harness's
active card selection gets **77%** of the final top 3 into the persona's true top 10 after four rounds, against 58%
for random cards and 7% for newest-first ([`eval/results.md`](eval/results.md)).

## Quick start

Requires Node 20+.

```bash
npm install
npm start           # http://localhost:3000
```

| URL | What |
|---|---|
| `/` | story slides (arrow keys or clicker; the last slide opens the shop) |
| `/shop` | the marketplace. Toggle **Human website ⇄ Agent website** and drag **"What's behind the hood?"** to see the live tool protocol, the database with photo transcriptions, and `taste.md` |
| `/board?q=Kommode` | the taste board on its own |
| `/benchmark` | build your ground truth (1) and read the results (2) |
| `/mcp` | the MCP endpoint (Streamable HTTP) |

## Use it from Claude

**Claude Desktop (local, no tunnel).** Desktop runs the server over stdio:
```bash
npm run desktop-config      # prints a config snippet with your checkout's absolute paths
```
Paste the `taste-shop` entry under `mcpServers` (Settings → Developer → *Edit Config*), restart Desktop and ask:
*"Ich suche eine Kommode, max 300 €, nichts Hochglänzendes."* Allow the app when Claude asks to display it.

**claude.ai (web or mobile).** A custom connector needs a public `https://` URL. Use the hosted demo
(`https://taste-capturing-harness.vercel.app/mcp`; its sessions reset when the function cold-starts), or tunnel your local server:
```bash
npm start                   # terminal 1
npm run tunnel              # terminal 2: Cloudflare quick tunnel → https://<random>.trycloudflare.com
```
Then go to Settings → Connectors → *Add custom connector* → `<url>/mcp`.

**Claude Code (plugin).**
```
/plugin marketplace add ThisIsWallE/taste-capturing-harness
/plugin install taste-shop@taste-capturing-harness
```
A terminal can't render MCP Apps, so the plugin also starts the web server and hands you a
`localhost:3000/board?session=…` link. Your profile lives in `~/.taste-shop/profile/taste.md`.

## How it works

```
 listings.json  ◀── scripts/scrape-kleinanzeigen.ts (real ads) ──▶ scripts/transcribe.ts (Claude vision → attributes)
      ▼
 src/core/db.ts         agent query: keyword + attribute filters + constraints, in one call
 src/taste/features.ts  transcription → sparse, interpretable features ("legs=tapered")
 src/taste/model.ts     evidence-count preference model, active-learning card selection, MMR top-k, explanations
 src/taste/session.ts   one shopping intent and its swipes; confidence; moodboard
 src/taste/profile.ts   long-term memory: taste.json (truth) + taste.md (rendered; hard rules are editable)
 src/core/tools.ts      the agent API, defined once
   ├─ src/mcp/server.ts   … as MCP tools + the ui://taste/board.html MCP App
   └─ src/web/server.ts   … as /api/tools/* for the website, /mcp over HTTP, /llms.txt
 ui/board.html          swipe board, moodboard and result views (in Claude, in the demo host, or standalone)
 src/benchmark/         ground truth, scoring (nDCG@3) and the live benchmark view
 eval/                  offline persona benchmark, holdout test, live benchmark runner
```

**Model-visible tools:** `search_listings`, `get_listing`, `start_taste_session` (renders the board),
`submit_feedback`, `refine_session`, `get_recommendations`, `show_listing`, `show_top_picks`,
`visualize_selection`, `draft_seller_message`, `contact_seller`, `save_taste_profile`, `get_taste_profile`,
`update_taste_profile` and `list_attributes`. Four more (`board_*`) are app-only: the board can call them, the model
never sees them, so photos never enter the model's context.

**The human website** also registers [WebMCP](https://webmachinelearning.github.io/webmcp/) tools: one per control a
person can use (search field, filters, result rows, pagination, gallery, message form), and nothing a person can't
see. The tools never return the photo transcriptions. `?nowebmcp` loads the page without them.

See **[docs/DESIGN.md](docs/DESIGN.md)** for the reasoning: why a database, how taste is captured, the options for
visual support in Claude, and why `taste.md` alone isn't enough.

## Running the benchmarks

**Live benchmark** (computer use vs WebMCP vs MCP; needs `ANTHROPIC_API_KEY` and Chrome):
1. Build your ground truth at `localhost:3000/benchmark` → *Ground truth*: rate every listing of a set (the model
   auto-skips listings it is confident you'd reject; you can review them), then sort your favourites in pairs.
   It is stored in `data/benchmark/` and is gitignored, because it is personal.
2. Check the cost, then run:
   ```bash
   npm run bench:web -- --dry-run --trials 3     # which sets have a ground truth + estimated cost, no API calls
   ANTHROPIC_API_KEY=… npm run bench:web -- --trials 3 --max-usd 15
   ```
   Defaults: Sonnet 5.5, all sets that have a ground truth, all three approaches. `--max-usd` (default 15) refuses to
   start above the estimate and stops once spending crosses it. Set `CHROME_PATH` if Chrome isn't in the default
   macOS location. Drag "Under the hood" on `/benchmark` to watch the run live.
3. Results go to `eval/results/taste-benchmark-<timestamp>.json` (with each run's score and a snapshot of the ground
   truth, so the hosted demo can show them) and to [`eval/web-benchmark.md`](eval/web-benchmark.md).

**Offline persona benchmark:** `npm run benchmark` → [`eval/results.md`](eval/results.md).

**Your own holdout test:** `npm run holdout -- create --n 30`, rate the held-out listings once at `/holdout`, do a
taste session, then `npm run holdout -- score <session_id>` for nDCG@3 and precision@3 against your labels.

## Scripts

| | |
|---|---|
| `npm start` | web + MCP over HTTP on :3000 |
| `npm run mcp` | MCP over stdio (+ web side-car) |
| `npm test` / `npm run typecheck` | unit tests / types |
| `npm run benchmark` | offline persona evaluation |
| `npm run bench:web` | live benchmark (see above) |
| `npm run holdout -- …` | one-shot human test set |
| `npm run scrape` / `npm run transcribe` | collect listings / describe their photos with Claude Haiku (needs `ANTHROPIC_API_KEY`) |
| `npm run build:vercel` | build the hosted demo into `.vercel/output` (Vercel runs this on every push to `main`) |
| `npm run deploy` | deploy from your checkout with the Vercel CLI; unlike a git deploy, it includes your local ground truth |

## Data, privacy and security

- **Listings** were collected once, slowly (1.5 s between requests) and in low volume, from public Kleinanzeigen
  search pages for research. Only the title, a truncated description, price, postcode-level location, date and
  photo are kept; seller names and contact details are not scraped (the shop shows made-up seller names). Photos
  and texts belong to their authors. If you are the author of a listing and want it removed, please open an issue.
  Check the site's terms before you scrape anything yourself.
- **Personal data stays local:** taste profiles, sessions, messages and the benchmark ground truth live in
  `data/` and are gitignored. On the hosted demo they live in the function's `/tmp` and reset on a cold start
  (a CLI deploy ships a copy of your local benchmark ground truth; a git deploy uses the snapshot stored with each
  benchmark run; set `TASTE_READONLY_LAB=1` to make the ground truth read-only).
- **Nothing is ever sent to a seller.** "Contact seller" only appends to `data/messages/messages.jsonl`.
- No secrets live in the repository: the API key is read from `ANTHROPIC_API_KEY` at run time, and only the
  scripts and the benchmark use it. The web server never calls a paid API.

## Out of scope and next steps

Large-scale scraping, ratings and real checkout are out of scope; price is only a filter. Next steps: more trials
per benchmark cell, visual-embedding features (similarity to loved photos), "this or that" pairwise cards,
per-category attribute schemas generated by Claude, and a shared taste vocabulary across shops.

## License

Code: [MIT](LICENSE). The listing texts and photos in `data/` belong to their authors and are not covered by the license.
