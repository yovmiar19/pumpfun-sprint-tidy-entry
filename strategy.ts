// Momentum sniper untuk replay Pump.fun.
//
// Idenya sederhana: jangan kejar koin yang baru lahir dan sepi. Tunggu
// sampai ada ledakan beli yang nyata — arus beli bersih besar dalam jendela
// pendek dan datang dari banyak dompet berbeda — lalu ikut masuk kecil.
// Posisi dijaga ketat: rugi dibatasi cepat, separuh keuntungan diamankan
// begitu naik cukup jauh, sisanya dibiarkan berlari dengan trailing stop.

import type {
  Batch,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// --- parameter gerbang masuk ---
const BURST_WINDOW_SLOTS = 300; // jendela ledakan, kira-kira dua menit
const BURST_NET_LAMPORTS = 3n * LAMPORTS; // arus beli bersih minimal 3 SOL
const BURST_MIN_BUYERS = 6; // pembeli unik minimal di jendela itu
const ENTRY_LAMPORTS = 70_000_000n; // ukuran masuk tetap 0,07 SOL
const MAX_COINS_PROBED = 24; // pagar probe: cukup melewati syarat 20 koin

// --- parameter keluar ---
const STOP_RATIO = 0.92; // keluar penuh bila nilai jatuh 8% dari biaya
const BANK_RATIO = 1.3; // jual separuh bila nilai naik 30%
const TRAIL_RATIO = 0.86; // keluar bila turun 14% dari puncak nilai

// Beli hanya bila harga eksekusi masih dekat harga keputusan; jual longgar
// supaya stop dan trailing tidak tertahan penolakan slippage.
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 3_000;

interface FlowPrint {
  slot: number;
  signedLamports: bigint; // positif untuk beli, negatif untuk jual
  buyer: Pubkey | null; // hanya terisi pada sisi beli
}

interface WatchedCoin {
  prints: FlowPrint[];
  attempted: boolean;
}

interface HeldCoin {
  sinceSlot: number;
  peakRatio: number;
  bankedHalf: boolean;
}

export class MomentumSniper {
  #coins = new Map<Pubkey, WatchedCoin>();
  #held = new Map<Pubkey, HeldCoin>();
  #probed = 0;

  decide(state: BotState, batch: Batch): OrderInput[] {
    this.#absorbTrades(batch);
    const orders: OrderInput[] = [];
    this.#guardPositions(state, orders);
    this.#huntEntries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  // Catat setiap trade yang lewat supaya ledakan bisa diukur dari arus
  // bersihnya, bukan dari satu pembelian besar seorang diri.
  #absorbTrades(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      let coin = this.#coins.get(event.mint);
      if (coin === undefined) {
        coin = { prints: [], attempted: false };
        this.#coins.set(event.mint, coin);
      }
      const amount = BigInt(event.quote_amount);
      coin.prints.push({
        slot: event.slot,
        signedLamports: event.is_buy ? amount : -amount,
        buyer: event.is_buy ? event.user : null,
      });
      const cutoff = batch.slot - BURST_WINDOW_SLOTS;
      while (coin.prints.length > 0 && coin.prints[0].slot < cutoff) {
        coin.prints.shift();
      }
    }
  }

  // Nilai posisi sekarang dibanding biayanya, memakai harga kurva terakhir.
  #valueRatio(state: BotState, mint: Pubkey): number | null {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined) return null;
    if (holding.cost_lamports === 0n) return null;
    if (curve.virtual_token_reserves === 0n) return null;
    const markedValue =
      (holding.token_amount * curve.virtual_quote_reserves) /
      curve.virtual_token_reserves;
    return Number(markedValue) / Number(holding.cost_lamports);
  }

  #guardPositions(state: BotState, orders: OrderInput[]): void {
    for (const mint of [...this.#held.keys()]) {
      if (!state.positions.has(mint)) this.#held.delete(mint);
    }
    for (const [mint, holding] of state.positions) {
      let tracked = this.#held.get(mint);
      if (tracked === undefined) {
        tracked = { sinceSlot: state.slot, peakRatio: 1, bankedHalf: false };
        this.#held.set(mint, tracked);
      }
      const ratio = this.#valueRatio(state, mint);
      if (ratio === null) continue;
      if (ratio > tracked.peakRatio) tracked.peakRatio = ratio;

      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue;
      if (this.#sellAlreadyPending(state, mint)) continue;

      const sellAll = (): void => {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      };

      if (state.slot - tracked.sinceSlot > 600 && ratio < 1.1) {
        sellAll();
        continue;
      }
      if (ratio <= STOP_RATIO) {
        sellAll();
        continue;
      }
      if (!tracked.bankedHalf && ratio >= BANK_RATIO) {
        tracked.bankedHalf = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount / 2n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        continue;
      }
      if (tracked.bankedHalf && tracked.peakRatio > 1.05 && ratio <= tracked.peakRatio * TRAIL_RATIO) {
        sellAll();
      }
    }
  }

  #sellAlreadyPending(state: BotState, mint: Pubkey): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell' && pending.order.mint === mint) {
        return true;
      }
    }
    return false;
  }

  #burstQualifies(coin: WatchedCoin): boolean {
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const print of coin.prints) {
      net += print.signedLamports;
      if (print.buyer !== null) buyers.add(print.buyer);
    }
    return net >= BURST_NET_LAMPORTS && buyers.size >= BURST_MIN_BUYERS;
  }

  #huntEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (this.#probed >= MAX_COINS_PROBED) return;
    const touchedThisBatch = new Set<Pubkey>();
    for (const event of batch.events) {
      if (event.event === 'TradeEvent') touchedThisBatch.add(event.mint);
    }

    for (const mint of touchedThisBatch) {
      if (this.#probed >= MAX_COINS_PROBED) return;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return;
      const coin = this.#coins.get(mint);
      if (coin === undefined || coin.attempted) continue;
      if (state.positions.has(mint)) continue;
      if (!this.#burstQualifies(coin)) continue;

      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.created_slot !== null && batch.slot - curve.created_slot > 150) continue;
      if (curve.real_quote_reserves > 15n * LAMPORTS) continue;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) {
        return;
      }
      if (state.maxBuyLamports(mint) < ENTRY_LAMPORTS) continue;
      if (state.freeCashLamports() < ENTRY_LAMPORTS + state.txFeeLamports()) {
        return;
      }

      coin.attempted = true;
      this.#probed += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: ENTRY_LAMPORTS,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }
}
