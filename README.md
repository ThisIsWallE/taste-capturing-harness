# Taste-capturing harness

**Taste capturing harness for a purchasing agent, on top of an agent-first shopping database.**

A study MVP. A Kleinanzeigen-style second-hand marketplace ("Kommode in München") is rebuilt the way an agent
would want it: one structured database, where every product photo is transcribed into attributes. On top of
that sits a harness that learns *your* taste from a few swipes on a visual board inside Claude. It shows a
moodboard and returns a top 3 with reasons. What it learns is stored long-term in `taste.md`.

| Human website | Agent website + "under the hood" |
|---|---|
| ![](docs/img/human-site.jpg) | ![](docs/img/under-the-hood.jpg) |

| Taste board (MCP App) | Top 3 + moodboard |
|---|---|
| ![](docs/img/board.jpg) | ![](docs/img/results.jpg) |

## Quick start

```bash
npm install
npm run seed        # synthetic dataset: 320 Kommoden + noise, with procedurally drawn photos (already committed)
npm start           # http://localhost:3000
```

- `http://localhost:3000`: the story slides (arrow keys / clicker; the last slide opens the shop).
Hosted demo: https://taste-capturing-harness.vercel.app (redeploy with `npm run deploy`; sessions there live in the function's `/tmp` and reset on a cold start).
- `http://localhost:3000/shop`: the marketplace. Toggle **Human website ⇄ Agent website**, and flip **"What's behind the hood?"** to see the live protocol, the database with photo transcriptions and `taste.md`. In Agent mode, send the prefilled message to watch a scripted agent drive the real tools and host the real MCP App.
- `http://localhost:3000/board?q=Kommode`: the taste board on its own.
- `http://localhost:3000/mcp`: the MCP endpoint (Streamable HTTP).

## Use it from Claude

The swipe board is an [MCP App](https://github.com/modelcontextprotocol/ext-apps), so it renders inside the chat.
A custom connector in claude.ai **can't use `localhost`**: Claude connects from Anthropic's servers, so it needs a public `https://` URL. There are two ways to test:

**A. Claude Desktop, local (easiest, no tunnel).** Desktop runs the server itself over stdio, the same way the official MCP Apps examples are tested.
```bash
npm run desktop-config      # prints a snippet with the absolute paths of your checkout
```
In Claude Desktop, go to Settings → Developer → *Edit Config*, paste the `taste-shop` entry under `mcpServers`, save, and **restart** Desktop. Start a new chat and ask: *"Ich suche eine Kommode, max 300 €, nichts Hochglänzendes."* Then click *Allow* when Claude asks to display the app.

**B. claude.ai (web/mobile) via a tunnel.**
```bash
npm start                   # terminal 1
npm run tunnel              # terminal 2: Cloudflare quick tunnel, no account needed → https://<random>.trycloudflare.com
```
Then go to Settings → Connectors → *Add custom connector* → `https://<random>.trycloudflare.com/mcp`, and enable it for the chat in the connectors menu. The quick-tunnel URL changes on every restart, so you'll have to re-add the connector. ngrok with a fixed domain avoids that. For more, see the [Claude connector testing docs](https://claude.com/docs/connectors/building/testing).

**Claude Code (plugin).**
```
/plugin marketplace add ThisIsWallE/taste-capturing-harness
/plugin install taste-shop@taste-capturing-harness
```
A terminal can't render MCP Apps. The plugin therefore also starts the web server, and the agent hands you a `localhost:3000/board?session=…` link. The `taste-shopping` skill tells Claude the workflow. Your profile lives in `~/.taste-shop/profile/taste.md`.

## How it works

```
 listings.json  ◀── scripts/scrape-kleinanzeigen.ts (real ads)  ──▶ scripts/transcribe.ts (Claude vision → attributes)
      │          ◀── scripts/seed.ts (synthetic ads + SVG photos)
      ▼
 src/core/db.ts         agent query: keyword + attribute filters + constraints, one call
 src/taste/features.ts  transcription → sparse interpretable features ("legs=tapered")
 src/taste/model.ts     evidence-count preference model, active-learning card selection, MMR top-k, explanations
 src/taste/session.ts   one shopping intent + its swipes; convergence/confidence; moodboard
 src/taste/profile.ts   long-term memory: taste.json (truth) + taste.md (rendered, hard rules editable)
 src/core/tools.ts      the agent API, defined once
   ├─ src/mcp/server.ts   … as MCP tools + ui://taste/board.html (MCP App)
   └─ src/web/server.ts   … as /api/tools/* for the website, /mcp over HTTP, /llms.txt
 ui/board.html          the swipe board + moodboard (works in Claude, in the demo host, or standalone)
```

**Tools:** `search_listings`, `get_listing`, `start_taste_session` (renders the board), `submit_feedback`,
`refine_session`, `get_recommendations` (renders the results loop), `show_listing` (one piece with photo, description
and the agent's pitch), `show_top_picks` (3 side by side), `visualize_selection` (selected pieces as one mood picture),
`draft_seller_message` (editable email composer; the user presses send), `contact_seller`, `save_taste_profile`,
`get_taste_profile`, `update_taste_profile`, `list_attributes`. Four more (`board_get_state`, `board_get_cards`,
`board_get_ranked`, `board_select`) are app-only: the board can call them, but the model never sees them, so photos
never go into the model's context.

**In-chat flow:** "Let's learn your taste. What do you like?" → swipe until 5 likes → a floating moodboard (the
liked pieces orbit a blend of their colours and shapes; "Is this you?") → a search animation → the results loop
(best match first; Select, Next, Back) → Done → visualize them together or write to the sellers. Every view can be
previewed standalone: `/board?view=listing&id=…`, `view=top3&session=…`, `view=visualize&id=a,b`, `view=compose&id=…`,
`view=results&session=…`.

See **[docs/DESIGN.md](docs/DESIGN.md)** for the reasoning: why a database, how taste is captured, the options for visual support in Claude, and why `taste.md` alone isn't enough (it's a hybrid here).

## Evaluation

**1. Simulated shoppers** (`npm run benchmark` → [`eval/results.md`](eval/results.md)): 6 personas with hidden taste × 5 seeds. Metric: share of the final top 3 that is in the persona's true top 10.

| Strategy | precision@3 |
|---|---|
| Human website (newest first) | 7% |
| Agent query, no taste | 7% |
| Harness, random cards (ablation), after rounds 1→4 | 18% → 39% → 47% → 58% |
| **Harness, active learning, after rounds 1→4** | **18% → 50% → 66% → 77%** |

Time to a shortlist: about 24 s of swiping (2 rounds) plus about 0.1 s of server time, versus about 2 min (modelled) for computer use to scroll to the first 3 good matches. Computer use also still doesn't know what you like.

**2. Your own one-shot test set** (do it once, before you start using the harness):
```bash
npm run holdout -- create --n 30     # held-out listings never appear on the board
open http://localhost:3000/holdout   # rate each 1–5 once → labels freeze
# … do a taste session in Claude or on /board …
npm run holdout -- score <session_id>
```
This reports nDCG@3 and precision@3 of the harness against your labels, compared with newest-first, relevance-only and random.

**3. Live benchmark** (`/benchmark` in the web app, `npm run bench:web` → [`eval/web-benchmark.md`](eval/web-benchmark.md)): four shopping tasks, done by the same Claude model in three ways: computer use on the human website, the same website through its WebMCP tools, and the agent-native database through MCP.

| Set | Task |
|---|---|
| Kommode | Finde eine coole Kommode für mich, modern oder Holz, nicht zu teuer (bis 200 €). |
| Lampe | Finde eine schöne Lampe für mich, nicht zu teuer (bis 50 €). |
| Couch- & Beistelltisch | Finde einen coolen Couch- oder Beistelltisch für mich, nicht zu teuer (bis 100 €). |
| Teppich | Finde einen schönen Teppich für mich, nicht zu teuer (bis 100 €). |

Each budget is about the 70th percentile of the set's prices. You rate the look only; the task tells the agents the budget, and scoring applies the same budget (your best listings within it are the ideal; picks over budget, or without a stated price, score 0).

Each approach runs one conversation in two calls:
1. **Call 1 → "without taste":** the agent answers with its top 3 and six options to show the user.
2. **Feedback:** a simulated user reacts to 5 of the 6 options (random which 5), straight from the ground truth: ❤ for the top third of the user's order, 👍 for other liked listings, 👎 for the rest. For MCP the reactions go into the taste engine, as if swiped on the board, and the agent gets `get_recommendations`. For computer use and WebMCP they arrive as a chat message.
3. **Call 2 → "with taste":** the agent continues and answers with a new top 3. Time, cost and tokens are both calls summed.

While a benchmark runs, drag the "Under the hood" grip on `/benchmark` to watch it live: every set × approach with its status (call 1, feedback, call 2), a live picture of the browser for computer use and WebMCP, the latest tool calls, steps, time and cost so far, and an event log. The harness writes this to `data/benchmark/live.json` (`--no-live` turns it off); taking the browser pictures is excluded from the measured time.

The ground truth (`/benchmark` → 1) is your own rating of every listing in a set: listings the model is confident you'd reject get auto-skipped (reviewable), and then you sort your favourites by picking the better of two. Results (`/benchmark` → 2) score every top 3 with nDCG@3 against your order, next to time and cost, with KPIs against computer use, per set and averaged over all sets (each set weighs the same). The benchmark runs every set that has a ground truth.

## Real data

The database holds about 450 real Munich listings scraped from Kleinanzeigen: Kommode, Lampe, Couchtisch, Beistelltisch and Teppich, about 100 each except Kommode (54). Claude Haiku described every photo. Listings whose photo shows no item for sale (service ads and the like) are marked `not_a_product` and never reach the agent. The synthetic seed data is still in `listings.json` but hidden; set `INCLUDE_SYNTHETIC=1` to bring it back (the tests do).
```bash
npm run scrape -- "https://www.kleinanzeigen.de/s-muenchen/lampe/k0l6411" --pages 4 --merge --category lampe
ANTHROPIC_API_KEY=… npm run transcribe          # Claude Haiku vision → structured attributes (structured outputs)
```
The scraper is deliberately slow (1.5 s between requests) and low-volume. Check the site's terms before using it.

## WebMCP

The human website registers [WebMCP](https://webmachinelearning.github.io/webmcp/) tools on `document.modelContext` (or on `navigator.modelContext` in older Chrome previews), with a small polyfill where neither exists. There is one tool per control a person can use, and no shortcuts: `read_page`, `view_photo`, the search field, location field and "Finden" button, the category chips, every sidebar filter (categories, price from/to, checkboxes, radius, "Filter anwenden"), result rows, page numbers, ads, and on a listing the back link, gallery thumbnails, the message form and the Kleinanzeigen link. An agent has to operate the page like a person and decide which controls matter. The tools only expose what the page shows, so they never return the photo transcriptions. The definitions live in `src/web/webmcp-tools.ts` and are listed in the documentation (KleinKramAI → Documentation → WebMCP). `?nowebmcp` loads the page without them; the benchmark's computer-use runs use that.

## Scripts

| | |
|---|---|
| `npm start` | web + MCP over HTTP on :3000 |
| `npm run mcp` | MCP over stdio (+ web side-car) |
| `npm test` / `npm run typecheck` | unit tests / types |
| `npm run benchmark` | simulated-persona evaluation |
| `npm run bench:web` | live benchmark: computer use vs WebMCP vs MCP, with/without taste (needs `ANTHROPIC_API_KEY`) |
| `npm run holdout -- …` | one-shot human test set |

## Out of scope / next

Large-scale scraping, ratings and real checkout are out of scope. Price is only a filter. Natural next steps:
- visual-embedding features (similarity to loved photos)
- "this or that" pairwise cards
- per-category attribute schemas generated by Claude
- a shared taste vocabulary across shops
