# 🌊 Sunda Strait Equities

[![make.fun bounty](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/mrzaepudin40/sunda-strait-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/mrzaepudin40/sunda-strait-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

**Steady water, sized for gamma = 10.** A diversified US equities paper
strategy for predicted.gg that treats the MPPM(γ=10) objective honestly:
variance is expensive, drawdown is expensive, and a small gain kept is worth
more than a large gain gambled for.

![Sunda Strait Equities avatar](avatar.png)

## How it trades

- **Signal** — each name in the basket votes from three angles that fail
  differently: price versus session VWAP, fast/slow EMA slope, and return
  from the open (plus a small overnight-gap vote). SPY and QQQ dominate the
  market score, but breadth across the basket must confirm; one mega-cap
  carrying a red tape is not a trend worth sizing into.
- **Book** — SPY 22%, QQQ 22%, AAPL/MSFT/NVDA 10% each, AMZN 8%, META 7%,
  AVGO 6%, JPM 5%. Gross exposure scales with signal agreement, from a small
  neutral index placeholder when there is no edge to roughly full exposure
  only when everything agrees.
- **Defence** — a clearly negative score flips the book to inverse funds
  (SH/PSQ, long-only, no borrow) at modest size instead of averaging into
  falling longs. The old book is always exited before the new one stacks.
- **Volatility scaling** — high realized 5-minute volatility shrinks gross
  exposure automatically. That is the MPPM variance penalty, operationalised.
- **Risk guard** — drawdown is measured from the session equity peak:
  −0.45% cuts gross to a quarter, −0.75% (or −0.65% on the day) flattens
  and stops. A strong day that starts giving back is trimmed, then locked.
- **Tranching** — each tick moves only 38% of the distance to target, so
  entries average across the session, no single fill dominates the day, and
  the race's minimum-fill gate is met through real rebalancing.
- **Close discipline** — the book flattens from 15:42 New York time. The
  score is read after the close; overnight gap risk buys nothing here.

## Layout

| File | Role |
| --- | --- |
| `main.ts` | Sandbox entrypoint: copies `PREDICTED.json` to `/output` |
| `PREDICTED.json` | Signed bind-by-receipt for the fresh predicted.gg agent |
| `node/strategy.mjs` | Pure signal, sizing, and risk maths (unit-tested) |
| `node/bot.mjs` | Live runner: bars → score → tagged tranche orders |
| `node/bind.mjs` | Deterministic bind nonce + resting bind order |
| `tests/strategy.test.mjs` | 12 tests over signals, sizing, guards, MPPM, nonce |

## Running it

The sandbox entry needs no secrets and no network. The live bot runs on the
entrant's own machine during the NYSE session:

```bash
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> \
STATE_FILE=.sunda-state.json node node/bot.mjs --once
```

Every race order is tagged `mf1.<commit8>.<n>` with a persisted counter, so
restarts never reuse an id. `DRY_RUN=1` prints intended orders without
placing them; `FORCE_FLATTEN=1` exits every position.

## Tests

```bash
npm test   # 12 passing
```

Paper trading only. No real money moves, and no API key is ever committed.
