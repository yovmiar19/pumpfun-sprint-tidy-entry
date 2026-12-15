// main.ts — entrypoint, Pump.fun 6H Paper Sprint (Dec 17).
// Grader runs `node main.ts`; the strategy lives in strategy.ts and the
// wire shim is vendored in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

function sanityCheck(): void {
  const p = PARAMS;
  const bad: string[] = [];
  if (!(p.stopLoss > 0 && p.stopLoss < p.takeHalf && p.takeHalf < p.takeAll)) bad.push('exit ladder');
  if (!(p.entrySol > 0 && p.probeSol >= 0.01)) bad.push('stakes');
  if (!(p.brakeResume > 0 && p.brakeResume < p.brakeDrawdown)) bad.push('brake band');
  if (!(p.youngestAge >= 0 && p.youngestAge < p.oldestAge)) bad.push('age window');
  if (!(p.minRise > 0 && p.minRise < p.maxRise)) bad.push('rise window');
  if (!(p.guardrailCoins >= 20)) bad.push('guardrail coins');
  if (!(p.trail > 0 && p.trail < p.takeHalf)) bad.push('trail width');
  if (bad.length > 0) throw new Error(`invalid PARAMS: ${bad.join(', ')}`);
}

sanityCheck();
await runBot(createStrategy(Object.freeze({ ...PARAMS })));
