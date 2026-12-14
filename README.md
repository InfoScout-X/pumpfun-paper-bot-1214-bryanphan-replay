[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/InfoScout-X/pumpfun-paper-bot-1214-bryanphan-replay/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/InfoScout-X/pumpfun-paper-bot-1214-bryanphan-replay/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# Quiet-launch paper scalper

Deterministic paper-trading bot for the make.fun pump.fun replay
(agent-fun/replay/v2): 10 SOL of paper money, recorded chain data,
ranked on net PnL after fees, and a paid place needs a 0.01 SOL round
trip on at least 20 coins plus a PnL above holding cash. No real
trading, no wallet, no network.

## Why this shape

The curve fee (~1.25% a side), the fixed transaction fee, and the
house cap of 1% of a coin's real reserve per reply make friction
several percent of a fresh coin's forced-small first buy. Replaying
the dev window, chasing momentum (many buyers, price already up) and
buying dips after dumps both lost to that friction; quiet launches
lost least. So:

- **Strict entry:** at most 20 slots old; real reserve 0.6-25 SOL;
  creator bought at most 0.5 SOL and has not sold; 2-5 distinct
  non-creator buyers; sell volume at most 25% of total; price at most
  10% above launch.
- **Stake:** 0.02 SOL target per coin, first buy at least 0.008 SOL
  and never above the 1% cap, topped up by adds as the reserve (and
  cap) grows while the coin is young and near launch. Slippage-refused
  buys are free and retried, at most three first attempts. Five coins
  held at most, one position per coin.
- **Exits:** creator sells; 120-slot time stop; 110 slots without a
  trade; -10% stop-loss; 10% trailing stop armed at +20%; +40%
  take-profit. Wide upside, because winners are right-tailed.
- **Pacing:** tiers relax (down to 0 buyers, 14% run-up, 0.45 SOL
  floor) only when behind a 26-coin pace for the 6-hour window, so
  the 20-coin guardrail is met with the cheapest coins available.

## Layout

- `main.ts` - grader entrypoint, wires SDK to strategy.
- `strategy.ts` - decisions and reasoning.
- `vendor/makefun-bot.ts` - kit SDK shim, vendored byte for byte.
- `LICENSE` - MIT (SPDX-License-Identifier: MIT).

Pure function of the batches fed in: no clock, randomness, or I/O, so
the two grading executions match byte for byte.
