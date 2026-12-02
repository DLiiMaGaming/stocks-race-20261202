[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/DLiiMaGaming/stocks-race-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/DLiiMaGaming/stocks-race-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Session Rider — stocks-race-24h-20261202-0400

Two-tier long-only bot racing four tokenized US stocks (NVDAX, QQQX, SPYX,
TSLAX) on 1-minute Solana DEX bars, $1,000 paper, for make.fun's
["Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400) ($100 pot).

## Idea

The dev window showed the whole move happens around the US session: the
xStocks drift overnight, then the pre-market run-up into the session carries
one big trend per name (NVDAX +466 bps in two hours), and the DEX price
fades overnight. So the bot rides one morning trend per name with a wide
trailing stop, exits before the overnight fade, and otherwise scalps sharp
10-bar dips back toward their bounce. It never trades the overnight chop.

## Tiers

- **Trend (NVDAX/TSLAX only):** 30-bar return >= 1.2x the expanding std of
  30-bar returns + uptick, entries 08:00-13:00 UTC only, one entry per
  symbol per window, $450. Exit at +500 bps, 120 bps trailing from the
  peak close, 60-bar return <= -80 bps, 400-bar hold cap, or 21:00 UTC.
- **Dip (all four):** 10-bar drop <= -1.6x the expanding 1m sigma + uptick,
  entries 08:00-20:00 UTC, $300, one $200 scale-in if it falls a further
  30 bps. Exit: sell half at +60 bps (all if under $25 would remain),
  all at +130 bps, stop -100 bps, 35 bps trailing once +15 bps,
  90-bar hold cap.

Volatility is estimated causally (expanding Welford over closes seen so
far). Avg entry is tracked from the fills the harness reports, not from
the fee-carrying cost basis. No clock, no network, no randomness:
the same bars give the same orders, run after run.

## Dev-window grade (local sweep, kit fill model)

- Full dev window: **+$18.91, 23 trades, max drawdown 1.02%**
- First half: +$18.17 (12 trades) — second half: +$1.14 (15 trades),
  both positive; 2x-fee stress: full window still +$4.84.

## Run

`node main.ts` (Node 22, TypeScript via type stripping). The entrypoint is
`main.ts` at the repo root; `vendor/makefun-bars.ts` is a byte-identical
copy of the kit's SDK shim.
