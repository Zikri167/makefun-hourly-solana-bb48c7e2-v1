# makefun-hourly-solana-bb48c7e2-v1

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Zikri167/makefun-hourly-solana-bb48c7e2-v1/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Zikri167/makefun-hourly-solana-bb48c7e2-v1/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic paper-trading bot for the make.fun hourly Solana bars sprint. It mostly holds cash and buys weakness only after the latest hour stops falling: sudden three-hour drops, or tokens sitting far below their trailing 24-hour high. A hard-to-trigger trend sleeve adds exposure when the whole market climbs broadly, since a prize requires beating buy-and-hold. Exits are mechanical (take profit, stop loss, trailing give-back, time stop, cooldown), sizing stays below the per-symbol cap, the bot de-risks as account drawdown grows, and tiny scheduled rotations in liquid symbols guarantee the minimum trade count in a quiet window. No network, no clock, no randomness: the same bars always produce the same orders.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout via the vendored shim in `vendor/makefun-bars.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=63s6rw9w&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
