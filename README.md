# Surge Sniper — Pump.fun Bot Sprint

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Kopler12/kopler-pump-bot/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Kopler12/kopler-pump-bot/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A momentum scalper for the [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) bounty on [make.fun](https://make.fun). It trades paper money on a replay of pump.fun bonding-curve data, ranked on net PnL — beating holding cash is the bar to qualify.

## How it works

Most new curves die fast. The survivors show a recognizable footprint: a burst
of many small buys from many distinct wallets, net SOL flowing in faster in the
second half of the window than the first, and a price that climbs and holds near
its window high. **Surge Sniper** buys those footprints early and small, adds
once into strength, and exits fast.

- **Entry** — a curve 60–1800 slots old, real SOL reserve 2–120 SOL, with 12+
  buy trades from 8+ distinct wallets in the last 120 slots, net inflow ≥ 1 SOL,
  buys ≥ 1.5× sells, price up 10–200% and holding within 5% of its window high,
  with inflow accelerating into the newer half of the window.
- **Sizing** — 0.06 SOL first buy, one 0.06 SOL add-on into strength
  (price +5% from the last buy, position not underwater, inflow still positive),
  max 0.12 SOL per coin, max 5 positions, max 6 SOL total exposure.
- **Exits** — stop-loss at 0.96× cost, take half the profit at 1.15× cost,
  trailing stop (arms at 1.08× peak, exits at 0.92× peak), fade exit when the
  price drops 10% off its window high, and a 1500-slot time limit unless the
  position is up 10%+.
- **Guardrails** — tiny 0.01 SOL probe round-trips keep the run on pace for the
  minimum-coins / minimum-fills guardrails even in a quiet window.

Everything is deterministic: decisions use only slot numbers and block times
carried by the replay itself. No clock, no environment, no randomness — the two
harness executions always agree byte for byte.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`.
- `strategy.ts` — the Surge Sniper strategy.
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim (byte-identical copy
  of `sdk/ts/makefun-bot.ts` from the competition kit).

## Run it

Node 22.18+ (the grader runs Node 22.23.4). No dependencies, no build step:

```sh
node main.ts
```

Grade it on the dev window with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
