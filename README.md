# btc-race-entry

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/yusufzmmz/btc-race-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/yusufzmmz/btc-race-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Drift Rider: a cbBTC/USDC scalp bot for make.fun's "BTC scalp race on 1-minute bars" bounty. It buys the full $1,000 of paper cash on the first tradable bar and holds it (the dev window is a slow random walk where active trading only bleeds the ~26 bps round-trip cost), then trades $120 slices around that core — selling after sharp 15-minute rises and buying back on pullbacks — to reach the 20-trade guardrail as cheaply as possible. Verified with the kit's grade-local on the frozen dev window: net PnL +$4.69, 21 trades, max drawdown 2.28%.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (one JSON line per 1-minute bar, one reply per batch). Standard library only, plus the vendored `vendor/makefun-bars.ts` shim from the kit.

---

<sub>Entered on [make.fun](https://make.fun/?ref=bnx8bqjv&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
