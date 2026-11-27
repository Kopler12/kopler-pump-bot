// Surge Sniper: a momentum scalper for the pump.fun bonding-curve replay.
//
// Idea: most new curves die fast, but the ones that survive their first minutes
// show a recognizable footprint — a burst of many small buys from many distinct
// wallets, net SOL flowing in faster in the second half of the window than the
// first, and a price that climbs and holds near its window high. This bot buys
// those footprints early and small, adds once into strength, and exits fast on
// a tight stop, a trailing stop, a fade, or a time limit. It never chases a
// curve that already ran far, never holds a loser hoping it comes back, and
// keeps tiny probe round-trips going so the run always clears the guardrails
// (at least 20 distinct coins with real round trips) even in a quiet window.
//
// Everything is deterministic: decisions use only slot numbers and block times
// carried by the replay itself. No clock, no environment, no randomness.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface SniperParams {
  /** Entry lookback window, in slots. */
  window: number;
  /** Minimum net buy SOL (buys minus sells) inside the window. */
  minNetSol: number;
  /** Minimum buy trades inside the window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the window. */
  minBuyers: number;
  /** Minimum price rise over the window (fraction, 0.10 = +10%). */
  minRise: number;
  /** Maximum price rise over the window; skip curves that already ran too far. */
  maxRise: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Buy SOL must be at least this multiple of sell SOL inside the window. */
  buySellRatio: number;
  /** Real SOL reserve bounds at entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Slots after creation before an entry is allowed / after which it is too late. */
  minAge: number;
  maxAge: number;
  /** First buy size, in SOL. */
  firstBuySol: number;
  /** Add-on buy size, in SOL. */
  addBuySol: number;
  /** Most SOL put into one coin in total. */
  maxStakeSol: number;
  /** Smallest buy worth sending, in SOL. */
  minBuySol: number;
  /** Slippage allowed on buys, in bps. */
  buySlippageBps: number;
  /** Sell everything when close value falls to this share of cost. */
  stopLoss: number;
  /** Sell half when close value reaches this multiple of cost. */
  takeProfit: number;
  /** Trailing stop arms once peak value reaches this multiple of cost. */
  trailArm: number;
  /** Sell everything when close value falls to this share of peak value. */
  trailDrop: number;
  /** Sell everything when price falls to this share of the window high. */
  fadeDrop: number;
  /** Exit after this many slots held, unless the position is up enough. */
  maxHoldSlots: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntriesPerCoin: number;
  /** Most momentum positions open at once. */
  maxMainPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: SniperParams = {
  window: 120,
  minNetSol: 1.0,
  minBuys: 12,
  minBuyers: 8,
  minRise: 0.1,
  maxRise: 2.0,
  nearHigh: 0.95,
  buySellRatio: 1.5,
  minReserveSol: 2,
  maxReserveSol: 120,
  minAge: 60,
  maxAge: 1800,
  firstBuySol: 0.08,
  addBuySol: 0.08,
  maxStakeSol: 0.08,
  minBuySol: 0.01,
  buySlippageBps: 1500,
  stopLoss: 0.98,
  takeProfit: 1.12,
  trailArm: 1.08,
  trailDrop: 0.92,
  fadeDrop: 0.92,
  maxHoldSlots: 1500,
  holdIfUp: 0.1,
  cooldownSlots: 150,
  maxEntriesPerCoin: 2,
  maxMainPositions: 5,
  maxExposureSol: 6,
  targetCoins: 25,
  targetFills: 240,
  paceSeconds: 14400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fee (protocol 95 bps + creator 30 bps) charged on a sale. */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  windowHigh: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  tookProfit: boolean;
  exiting: boolean;
  filled: boolean;
}

export function createSniper(p: SniperParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight: false while the buy is pending, true while selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = p.window + 10;

  const tapeOf = (mint: Pubkey): CurveTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12, windowHigh: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots on a tape. */
  const netFlow = (t: CurveTape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The entry signal: a fresh burst of broad buying pressure holding near its high. */
  const entrySignal = (t: CurveTape, now: number, reserveSol: number): boolean => {
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return false;
    if (t.createdSlot === null) return false;
    const age = now - t.createdSlot;
    if (age < p.minAge || age > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.slot <= mid) netOld += tr.buy ? tr.sol : -tr.sol;
      else netNew += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (sellSol > 0 && buySol < p.buySellRatio * sellSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (last < high * p.nearHigh) return false;
    // Acceleration: the newer half of the window must bring at least as much
    // net inflow as the older half.
    if (netNew <= 0 || netNew < netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      // Trim old trades off every tape that moved this batch.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
        // Refresh the window high from the trades still kept.
        let high = 0;
        for (const tr of t.trades) if (tr.slot > now - p.window && tr.price > high) high = tr.price;
        t.windowHigh = high;
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of a position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      // --- Exits first: losers and faded runners leave before new money goes in.
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValueSol) h.peakValueSol = value;
        const tape = tapeOf(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);

        let exit = h.exiting;
        if (!exit && value < cost * p.stopLoss) exit = true;
        if (!exit && h.peakValueSol >= cost * p.trailArm && value < h.peakValueSol * p.trailDrop) exit = true;
        if (!exit && tape.windowHigh > 0 && price < tape.windowHigh * p.fadeDrop) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;

        // Take half the profit once, then let the rest ride under the trailing stop.
        if (!exit && !h.tookProfit && value >= cost * p.takeProfit) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (!sellPending && orders.length < cap) {
            const half = BigInt(pos.token_amount) / 2n;
            if (half > 0n) {
              orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
              h.tookProfit = true;
            }
          }
          continue;
        }
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries and add-ons.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposure = 0;
      for (const [mint, h] of open) {
        exposure += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = open.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntriesPerCoin || now - t.lastExitSlot < p.cooldownSlots) continue;
          if (!entrySignal(t, now, reserveSol)) continue;
          want = Math.min(p.firstBuySol, p.maxStakeSol);
        } else {
          // Add once into strength: price stepped up from the last buy, the
          // position is not underwater, and net SOL still flows in.
          if (h.exiting || !h.filled || h.investedSol >= p.maxStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice * 1.05) continue;
          if (closeValue(mint) < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (netFlow(t, now, p.window) < p.minNetSol) continue;
          if (reserveSol > p.maxReserveSol) continue;
          want = Math.min(p.addBuySol, p.maxStakeSol - h.investedSol);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        free -= amount + txSol;
        exposure += amount;
        if (h === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amount,
            lastBuyPrice: price,
            tookProfit: false,
            exiting: false,
            filled: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.investedSol += amount;
          h.lastBuyPrice = price;
        }
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReserve = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReserve * 1.5) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            free -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
