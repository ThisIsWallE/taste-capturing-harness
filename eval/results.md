# Benchmark: simulated shoppers

Catalog: 340 listings · 6 personas × 5 seeds · 4 rounds × 8 cards.

**Metric:** precision@3 = share of the final top 3 that are among the persona's true top 10 (by hidden utility).

| Persona | Human site (newest first) | Agent, no taste | Harness, random cards (r1→r4) | Harness, active (r1→r4) | Human must scroll to see 3 of top-10 |
|---|---|---|---|---|---|
| Mid-century purist | 0% | 0% | 13% → 27% → 33% → 67% | 20% → 33% → 60% → 67% | 99 listings (~5 pages) |
| Scandi minimalist | 0% | 0% | 40% → 40% → 47% → 47% | 0% → 47% → 53% → 60% | 98 listings (~4 pages) |
| Romantic shabby-chic | 0% | 0% | 7% → 40% → 53% → 60% | 33% → 60% → 73% → 87% | 72 listings (~3 pages) |
| Industrial loft | 33% | 33% | 20% → 33% → 33% → 47% | 13% → 60% → 73% → 80% | 82 listings (~4 pages) |
| Boho / rattan | 0% | 0% | 0% → 53% → 53% → 53% | 33% → 60% → 73% → 87% | 74 listings (~4 pages) |
| Student on a budget | 7% | 7% | 27% → 40% → 60% → 73% | 7% → 40% → 60% → 80% | 115 listings (~5 pages) |
| **All** | **7%** | **7%** | **18% → 39% → 47% → 58%** | **18% → 50% → 66% → 77%** | |

## Time to a shortlist

| | Time | Notes |
|---|---|---|
| Agent-first + harness (2 rounds) | ~24 s | 16 swipes × 1.5 s + 93 ms server time for 4 rounds |
| Computer use on the human site | ~2 min | scroll ~4.1 pages × 25 s + open 3 listings × 12 s — and it still needs to be told what the user likes |
| Computer use, read everything | ~6 min | all 14 pages |

_Assumptions are modelled, not measured; replace them with your own stopwatch numbers from a real computer-use run._
