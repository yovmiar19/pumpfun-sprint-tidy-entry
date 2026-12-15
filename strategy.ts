// strategy.ts — Dec 17 pump.fun 6h paper sprint (tidy-panda edition).
// Tuned from the Dec 15 entry: slightly looser burst gates (3.0 SOL net,
// 6 buyers) with a touch more size, a tighter stop, and more room before
// banking half — the Dec 15 tape showed runners carrying the result.
// Thesis: a newborn curve that deserves capital shows a broad, one-sided
// buy burst in its first seconds — many distinct wallets, net inflow of
// several SOL, price lifted off the open but not yet doubled, still
// pressing its high. Join that burst once, small. No averaging up into
// strength: yesterday's run showed the add mostly chased extensions.
// Instead bank half on the first real pop, then give the rest room —
// a wide trail after banking, a far take-all — because the whole result
// is carried by a handful of runners. Cut losers fast, exit stale tape,
// and keep minimum-size probes only as insurance for the 20-coin bar.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export const PARAMS = {
  youngestAge: 5,
  oldestAge: 25,
  tapeWindow: 10,
  minNetSol: 3.0,
  minBuyers: 6,
  minBuySellRatio: 5,
  minRise: 0.05,
  maxRise: 0.6,
  nearHigh: 0.97,
  entrySol: 0.07,
  maxConcurrent: 4,
  exposureCapSol: 3,
  probeSol: 0.01,
  guardrailCoins: 20,
  stopLoss: 0.08,
  takeHalf: 0.30,
  takeAll: 0.8,
  trail: 0.14,
  staleSlots: 90,
  brakeDrawdown: 0.1,
  brakeResume: 0.05,
  slippageBps: 800,
  minOrderSol: 0.005,
};

type Params = typeof PARAMS;

interface SlotFlow {
  slot: number;
  net: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  creatorSold: boolean;
  bundled: boolean;
}

interface Coin {
  mint: string;
  bornSlot: number;
  creator: string;
  openPrice: number;
  highPrice: number;
  lastPrice: number;
  flows: SlotFlow[];
}

interface Trade {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  spentSol: number;
  bankedHalf: boolean;
  lastProgressSlot: number;
}

function curvePrice(quote: bigint, token: bigint): number {
  return token === 0n ? 0 : Number(quote) / Number(token);
}

function sizeOrder(wantSol: number, cap: bigint, free: bigint): bigint {
  let lamports = BigInt(Math.floor(wantSol * LAMPORTS));
  if (lamports > cap) lamports = cap;
  if (lamports > free) lamports = free;
  return lamports;
}

export function createStrategy(params: Params = PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const trades = new Map<string, Trade>();
  const everBought = new Set<string>();
  let peakEquity = 0;
  let braked = false;
  let probesUsed = 0;
  let firstSlot = -1;

  function equity(state: BotState): number {
    let total = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const px = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      total += (Number(holding.token_amount) * px) / LAMPORTS;
    }
    return total;
  }

  function ingest(state: BotState, batch: Batch): void {
    if (firstSlot < 0) firstSlot = batch.slot;
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const px = curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        coins.set(event.mint, {
          mint: event.mint,
          bornSlot: event.slot,
          creator: event.creator,
          openPrice: px,
          highPrice: px,
          lastPrice: px,
          flows: [],
        });
      } else if (event.event === 'CompleteEvent') {
        coins.delete(event.mint);
      } else if (event.event === 'TradeEvent') {
        const px = curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        let coin = coins.get(event.mint);
        if (!coin) {
          const curve = state.curves.get(event.mint);
          coin = {
            mint: event.mint,
            bornSlot: curve?.created_slot ?? event.slot,
            creator: event.creator,
            openPrice: px,
            highPrice: px,
            lastPrice: px,
            flows: [],
          };
          coins.set(event.mint, coin);
        }
        const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
        let flow = coin.flows[coin.flows.length - 1];
        if (!flow || flow.slot !== event.slot) {
          flow = {
            slot: event.slot,
            net: 0,
            buys: 0,
            sells: 0,
            buyers: new Set<string>(),
            creatorSold: false,
            bundled: false,
          };
          coin.flows.push(flow);
        }
        flow.net += event.is_buy ? sol : -sol;
        if (event.is_buy) {
          flow.buys += sol;
          flow.buyers.add(event.user);
          if (event.slot - coin.bornSlot <= 2 && sol >= 2) flow.bundled = true;
        } else {
          flow.sells += sol;
          if (event.user === coin.creator || event.user === event.creator) flow.creatorSold = true;
        }
        if (px > coin.highPrice) coin.highPrice = px;
        coin.lastPrice = px;
        const cutoff = batch.slot - params.tapeWindow - 5;
        while (coin.flows.length > 0 && coin.flows[0].slot < cutoff) coin.flows.shift();
      }
    }
    // Prune long-dead curves we never bought so the map stays small over
    // a six-hour tape; held coins keep their flow history for exits.
    if (batch.slot % 500 === 0) {
      for (const [mint, coin] of coins) {
        if (!trades.has(mint) && batch.slot - coin.bornSlot > 400) coins.delete(mint);
      }
    }
  }

  // A coin earns an entry only when its opening tape is broad and
  // one-sided: enough net SOL, enough distinct buyers, buys dwarfing
  // sells, price lifted but not doubled, still near its high, and no
  // creator dump or bundled whale in the window.
  function burstScore(coin: Coin, slot: number): number {
    const age = slot - coin.bornSlot;
    const rise = coin.openPrice > 0 ? coin.lastPrice / coin.openPrice - 1 : -1;
    const gates = [
      age >= params.youngestAge && age <= params.oldestAge,
      rise >= params.minRise && rise <= params.maxRise,
      coin.lastPrice >= coin.highPrice * params.nearHigh,
    ];
    if (gates.includes(false)) return -1;
    const window = coin.flows.filter((f) => f.slot >= slot - params.tapeWindow);
    if (window.some((f) => f.creatorSold || f.bundled)) return -1;
    const net = window.reduce((acc, f) => acc + f.net, 0);
    const buys = window.reduce((acc, f) => acc + f.buys, 0);
    const sells = window.reduce((acc, f) => acc + f.sells, 0);
    const buyers = new Set(window.flatMap((f) => [...f.buyers]));
    const strong =
      net >= params.minNetSol &&
      buyers.size >= params.minBuyers &&
      buys >= Math.max(sells, 0.001) * params.minBuySellRatio;
    return strong ? net / Math.sqrt(buyers.size) : -1;
  }

  function recentNet(coin: Coin | undefined, slot: number, slots: number): number {
    if (!coin) return 0;
    return coin.flows
      .filter((f) => f.slot >= slot - slots)
      .reduce((acc, f) => acc + f.net, 0);
  }

  // Exit ladder, checked in priority order every batch: hard stop,
  // far take-all, wide trail once half is banked, tape turning against
  // us, stale position, and finally banking half on the first pop.
  function manageExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, trade] of [...trades]) {
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount === 0n) {
        if (batch.slot - trade.entrySlot > 10) trades.delete(mint);
        continue;
      }
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      const px = curve
        ? curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves)
        : (coin?.lastPrice ?? trade.entryPrice);
      if (px > trade.peakPrice) {
        trade.peakPrice = px;
        trade.lastProgressSlot = batch.slot;
      }
      const gain = trade.entryPrice > 0 ? px / trade.entryPrice - 1 : 0;
      const exitAll =
        gain <= -params.stopLoss ||
        gain >= params.takeAll ||
        (trade.bankedHalf && px <= trade.peakPrice * (1 - params.trail)) ||
        (gain < params.takeHalf && recentNet(coin, batch.slot, 5) < -0.5) ||
        (gain < params.takeHalf && batch.slot - trade.lastProgressSlot > params.staleSlots);
      if (exitAll) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: params.slippageBps });
        trades.delete(mint);
      } else if (!trade.bankedHalf && gain >= params.takeHalf) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount / 2n, max_slippage_bps: params.slippageBps });
        trade.bankedHalf = true;
      }
    }
  }

  function findEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const now = equity(state);
    if (now > peakEquity) peakEquity = now;
    if (peakEquity > 0) {
      const drawdown = 1 - now / peakEquity;
      if (!braked && drawdown >= params.brakeDrawdown) braked = true;
      if (braked && drawdown <= params.brakeResume) braked = false;
    }
    const capCount = Math.min(params.maxConcurrent, state.hello.caps.max_open_positions);
    if (state.committedPositionCount() >= capCount) return;
    let exposure = 0;
    for (const trade of trades.values()) exposure += trade.spentSol;
    if (exposure >= params.exposureCapSol) return;

    // Rank every fresh curve by burst score; strongest tape first.
    const candidates: { coin: Coin; score: number; probe?: boolean }[] = [...coins.values()]
      .filter((coin) => !everBought.has(coin.mint) && !trades.has(coin.mint))
      .map((coin) => ({ coin, score: burstScore(coin, batch.slot) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score);

    // Guardrail insurance: late in the window, if too few coins were
    // ever bought, minimum-size probes on clean modest tapes keep the
    // 20-coin bar reachable without risking real size.
    const elapsedSlots = batch.slot - firstSlot;
    const needProbe = everBought.size < params.guardrailCoins && elapsedSlots > 15000 && probesUsed < 6;
    if (candidates.length === 0 && needProbe) {
      for (const coin of coins.values()) {
        if (everBought.has(coin.mint) || trades.has(coin.mint)) continue;
        const age = batch.slot - coin.bornSlot;
        if (age < 3 || age > 60) continue;
        const tainted = coin.flows.some((f) => f.creatorSold || f.bundled);
        const net = coin.flows.reduce((acc, f) => acc + f.net, 0);
        const buyers = new Set(coin.flows.flatMap((f) => [...f.buyers]));
        if (!tainted && net >= 1 && buyers.size >= 3) candidates.push({ coin, score: net, probe: true });
      }
      candidates.sort((a, b) => b.score - a.score);
    }
    for (const { coin, probe } of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const pendingBuys = orders.filter((o) => o.side === 'buy').length;
      if (state.committedPositionCount() + pendingBuys >= capCount) break;
      const want = probe || braked ? (needProbe ? params.probeSol : 0) : params.entrySol;
      if (want <= 0) break;
      const lamports = sizeOrder(want, state.maxBuyLamports(coin.mint), state.freeCashLamports());
      if (lamports < BigInt(Math.floor(params.minOrderSol * LAMPORTS))) continue;
      orders.push({ side: 'buy', mint: coin.mint, quote_lamports: lamports, max_slippage_bps: params.slippageBps });
      if (probe) probesUsed += 1;
      everBought.add(coin.mint);
      trades.set(coin.mint, {
        mint: coin.mint,
        entrySlot: batch.slot,
        entryPrice: coin.lastPrice,
        peakPrice: coin.lastPrice,
        spentSol: Number(lamports) / LAMPORTS,
        bankedHalf: false,
        lastProgressSlot: batch.slot,
      });
      exposure += Number(lamports) / LAMPORTS;
      if (exposure >= params.exposureCapSol) break;
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(state, batch);
      const orders: OrderInput[] = [];
      manageExits(state, batch, orders);
      findEntries(state, batch, orders);
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
