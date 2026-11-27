// Surge Sniper — entrypoint for the pump.fun replay bot.
//
// The grader runs this file as `node /bot/main.ts` (Node strips the types;
// no build step, no install). All of the strategy lives in strategy.ts;
// this file only wires it to the replay protocol through the vendored shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniper } from './strategy.ts';

await runBot(createSniper());
