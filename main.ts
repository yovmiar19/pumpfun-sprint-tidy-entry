// Titik masuk bot: serahkan urusan kabel ke shim vendor, keputusan dagang
// sepenuhnya milik MomentumSniper di strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { MomentumSniper } from './strategy.ts';

const sniper = new MomentumSniper();

await runBot({
  onBatch(state, batch) {
    return sniper.decide(state, batch);
  },
});
