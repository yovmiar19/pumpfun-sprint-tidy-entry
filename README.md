# Pump.fun 6H Paper Trading Sprint — Dec 17 Momentum Sniper

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/yovmiar19/pumpfun-sprint-tidy-entry/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/yovmiar19/pumpfun-sprint-tidy-entry/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Momentum sniper for the pump.fun 6-hour paper-trading replay: joins broad,
one-sided buy bursts on newborn curves (many distinct buyers, net inflow,
price lifted but not doubled, no creator dump or bundled whale), banks half
on the first pop, trails the rest wide, cuts losers fast, and keeps
minimum-size probes only as insurance for the 20-coin guardrail.

Local dev grade (kit dataset, process driver): net +0.0243 SOL, 64 fills over
31 coins, guardrails met.

Run: `node main.ts` (Node 22+, zero dependencies; strategy in `strategy.ts`,
wire shim vendored in `vendor/makefun-bot.ts`).
