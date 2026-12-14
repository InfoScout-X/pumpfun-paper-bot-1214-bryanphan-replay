// Entrypoint: the grader runs `node /bot/main.ts` and speaks
// agent-fun/replay/v2 - a hello with capital/caps/fees/latency, then one
// batch per slot with that slot's events, marks, and fills. Each batch is
// answered with paper buy/sell orders against 10 SOL of paper money.
// No wallet, no chain, no network; fills are simulated by the house.
//
// This file only wires the vendored SDK shim (vendor/makefun-bot.ts, a
// byte-identical copy of the kit's sdk/ts/makefun-bot.ts) to strategy.ts,
// where the trading logic and its reasoning live.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
