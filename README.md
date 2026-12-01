![Node](https://img.shields.io/badge/node-20%2B-339933.svg)
![MCP](https://img.shields.io/badge/MCP-App-6b4fbb.svg)
![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Status](https://img.shields.io/badge/status-research-brightgreen)

# 🛍️ Taste-capturing harness

**A shopping agent that learns what *you* like, on top of a second-hand marketplace rebuilt for agents.**

🔗 **[Live demo](https://taste-capturing-harness.vercel.app)** ·
[the shop](https://taste-capturing-harness.vercel.app/shop) ·
[benchmark results](https://taste-capturing-harness.vercel.app/benchmark#results)

---

## 📘 What it is

An experiment in how shopping could work once agents do it, built in the elective **Products for Agents** at
[CDTM](https://cdtm.com) (Center for Digital Technology and Management). It has two parts:

- **An agent-native shop.** About 450 demo listings (chests of drawers, lamps, tables, rugs) for a fictional Munich
  marketplace, in one structured database where every product photo is transcribed into attributes.
- **A taste-capturing harness.** A swipe board that runs inside Claude as an [MCP App](https://github.com/modelcontextprotocol/ext-apps).
  It learns your taste from a few reactions, shows a moodboard, returns a top 3 with reasons and remembers what it
  learned in `taste.md`.

| Human website | Agent website + "under the hood" |
|---|---|
| ![Human website](docs/img/human-site.jpg) | ![Agent website with the live protocol](docs/img/under-the-hood.jpg) |

### 💬 In Claude

*"Please find me a nice lamp in Munich from Kleinkram! Not too expensive!"*: the whole flow runs inside the chat.

| 1 · Swipe until 5 likes | 2 · "Is this you?" moodboard |
|---|---|
| ![Swipe board in Claude](docs/img/claude-board.jpg) | ![Moodboard in Claude](docs/img/claude-moodboard.jpg) |
| **3 · Matches, best first: select your favourites** | **4 · Editable messages to the sellers** |
| ![Matches in Claude](docs/img/claude-matches.jpg) | ![Seller messages in Claude](docs/img/claude-messages.jpg) |

---

## 📊 Key result

> **Only five likes lead to better, faster, and cheaper results.**

![Benchmark takeaway](docs/img/benchmark-takeaway.jpg)

The same Claude model (Sonnet 5.5) does four shopping tasks in three ways: **computer use** on the human website,
the same website through its **WebMCP** tools, and the **agent-native database through MCP**. Each agent answers
once, gets ❤ / 👍 / 👎 on five suggestions from a simulated user, and answers again. Every top 3 is scored with
nDCG@3 against one person's ranking of every listing.

| Mean over 4 tasks | Trials per task | Quality without → with taste (nDCG@3) | Time per task | Cost per task |
|---|---|---|---|---|
| Computer use (screenshots) | 4 | 0.20 → **0.45** | 269 s | $0.46 |
| Browser + WebMCP tools | 15 | 0.30 → **0.51** | 87 s | $0.27 |
| Agent-native DB + MCP | 15 | 0.22 → **0.46** | **19 s** | **$0.06** |

- Time and cost include both answers. WebMCP and MCP are averaged over 15 trials per task, computer use over 4
  ([`eval/web-benchmark.md`](eval/web-benchmark.md) has every set).
- Five reactions add +0.21 to +0.25 nDCG@3 in every approach. MCP gets there 14× faster and 7.8× cheaper than computer use.
- Computer use spends almost half its time on local browser work (123 of 271 s), not on the model.
- In an offline test with 6 simulated shoppers, the harness gets **77%** of its top 3 into the shopper's true top 10,
  against 58% for random cards ([`eval/results.md`](eval/results.md)).
- The [results page](https://taste-capturing-harness.vercel.app/benchmark#results) has a **Presentation** view
  and a **Full Results** view with every number.

---

## 🚀 Quick start

Requires Node 20+.

```bash
npm install
npm start           # http://localhost:3000
```

| URL | What |
|---|---|
| `/` | story slides (arrow keys; the last slide opens the shop) |
| `/shop` | the marketplace: toggle **Human ⇄ Agent website** and drag **"under the hood"** to see the live protocol |
| `/board?q=Kommode` | the taste board on its own |
| `/benchmark` | build your ground truth and read the results |
| `/mcp` | the MCP endpoint (Streamable HTTP) |

---

## 🤖 Use it from Claude

### Claude Desktop (local)

```bash
npm run desktop-config      # prints a config snippet with your checkout's paths
```

Paste the `taste-shop` entry under `mcpServers` (Settings → Developer → *Edit Config*), restart Desktop and ask
for something, e.g. *"Ich suche eine Kommode, max 300 €, nichts Hochglänzendes."* Allow the app when Claude asks
to display it.

### claude.ai (web or mobile)

Add a custom connector (Settings → Connectors) with the hosted demo, `https://taste-capturing-harness.vercel.app/mcp`,
or tunnel your local server:

```bash
npm start                   # terminal 1
npm run tunnel              # terminal 2: prints https://<random>.trycloudflare.com → use <url>/mcp
```

### Claude Code (plugin)

```
/plugin marketplace add ThisIsWallE/taste-capturing-harness
/plugin install taste-shop@taste-capturing-harness
```

A terminal can't show MCP Apps, so the plugin gives you a `localhost:3000/board?session=…` link instead. Your
profile lives in `~/.taste-shop/profile/taste.md`.

---

## 🧭 How it works

```
 listings.json  ──▶  scripts/transcribe.ts   photos → attributes (Claude vision)
 src/core/db.ts         keyword + attribute filters + constraints, in one call
 src/taste/             features, preference model, active card selection, sessions, taste.md profile
 src/core/tools.ts      the agent API, defined once
   ├─ src/mcp/server.ts   … as MCP tools + the board MCP App
   └─ src/web/server.ts   … as /api/tools/* for the website, /mcp over HTTP, /llms.txt
 ui/board.html          swipe board, moodboard and results
 src/benchmark/, eval/  ground truth, scoring and the benchmark runners
```

<details>
<summary><b>Tools the agent sees</b></summary>

`search_listings`, `get_listing`, `start_taste_session` (renders the board), `submit_feedback`, `refine_session`,
`get_recommendations`, `show_listing`, `show_top_picks`, `visualize_selection`, `draft_seller_message`,
`contact_seller`, `save_taste_profile`, `get_taste_profile`, `update_taste_profile`, `list_attributes`.

Four more (`board_*`) are app-only: the board calls them and the model never sees them, so photos never enter the
model's context.

The **human website** registers [WebMCP](https://webmachinelearning.github.io/webmcp/) tools too: one per control a
person can use, and nothing a person can't see. `?nowebmcp` loads the page without them.
</details>

The reasoning behind the design (why a database, how taste is captured, why `taste.md` alone isn't enough) is in
**[docs/DESIGN.md](docs/DESIGN.md)**.

---

## 🧪 Running the benchmarks

### Live benchmark

Computer use vs WebMCP vs MCP. Needs `ANTHROPIC_API_KEY` and Chrome.

1. **Build your ground truth** at `localhost:3000/benchmark`: rate every listing of a set, then sort your favourites
   in pairs. It stays in `data/benchmark/` (gitignored).
2. **Check the cost, then run:**
   ```bash
   npm run bench:web -- --dry-run --trials 3            # estimated cost, no API calls
   ANTHROPIC_API_KEY=… npm run bench:web -- --trials 3 --max-usd 15
   ```
3. **Read the results** at `/benchmark` → *Results*, or in [`eval/web-benchmark.md`](eval/web-benchmark.md).

<details>
<summary>Options and output</summary>

- Defaults: Sonnet 5.5, every set that has a ground truth, all three approaches.
- `--max-usd` (default 15) refuses to start above the estimate and stops once spending crosses it.
- Set `CHROME_PATH` if Chrome isn't in the default macOS location.
- Drag "under the hood" on `/benchmark` to watch the run live.
- Each run is saved to `eval/results/taste-benchmark-<timestamp>.json`, with a snapshot of the ground truth so the
  hosted demo can show it.
</details>

### Other tests

- **Offline persona benchmark:** `npm run benchmark` → [`eval/results.md`](eval/results.md)
- **Your own holdout test:** `npm run holdout -- create --n 30`, rate the held-out listings at `/holdout`, do a taste
  session, then `npm run holdout -- score <session_id>`.

---

## 📜 Scripts

| Command | What it does |
|---|---|
| `npm start` | web + MCP over HTTP on :3000 |
| `npm run mcp` | MCP over stdio (+ web side-car) |
| `npm test` / `npm run typecheck` | unit tests / types |
| `npm run benchmark` | offline persona evaluation |
| `npm run bench:web` | live benchmark |
| `npm run holdout -- …` | one-shot human test set |
| `npm run transcribe` | describe the listing photos with Claude Haiku |
| `npm run build:vercel` | build the hosted demo (Vercel runs this on every push to `main`) |
| `npm run deploy` | deploy from your checkout with the Vercel CLI, including your local ground truth |

---

## 🔒 Data and privacy

- **Demo listings.** Nothing is for sale; sellers, ratings and messages are made up. Each listing keeps a title, a
  short description, price, postcode, date and one photo. Authors can ask for removal by opening an issue.
- **Personal data stays local.** Taste profiles, sessions, messages and the ground truth live in `data/` and are
  gitignored. On the hosted demo they live in `/tmp` and reset on a cold start
  (`TASTE_READONLY_LAB=1` makes the ground truth read-only).
- **Nothing is sent to a seller.** "Contact seller" only writes to `data/messages/messages.jsonl`.
- **No secrets in the repo.** The API key is read from `ANTHROPIC_API_KEY`, and the web server never calls a paid API.

## 🔭 Next steps

More trials per benchmark cell, visual-embedding features, "this or that" pairwise cards, per-category attribute
schemas and a shared taste vocabulary across shops. Real sellers and checkout are out of scope.

## 📄 License

Code: [MIT](LICENSE). The listing texts and photos in `data/` belong to their authors and are not covered by the license.
