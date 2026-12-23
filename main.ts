// solana-1h-paper-dec22 — deterministic volatility-targeted risk-parity bot
// for make.fun's solana-bars-1h template (agent-fun/bars-replay/v1).
//
// Contest shape (from the template): 72 hourly bars, no warm-up, 10,000 USDC
// paper capital, seven Solana symbols, orders decided on a bar fill at the
// next bar's open, fee + slippage + pool impact per side, at most 25% of
// equity in one name, long only. Guardrails: at least 8 trades and at most
// 25% max drawdown. A paid place also needs net PnL strictly above the house
// equal-weight buy-and-hold baseline on the same unseen window.
//
// Design idea, different from a breakout/trend-sleeve bot: exposure is a
// continuous dial, not a switch, and the book is shaped by risk, not by
// chasing the hottest name. Two facts drive the calibration. First, the
// baseline is fully invested from its first fill, so any design that sits
// materially under-invested in a merely flat-to-rising window starts with a
// hole it rarely climbs out of; the dial therefore lives near full exposure
// unless the market is actually falling. Second, hourly rotation churn is
// expensive (a round trip costs roughly 30-60 bps all-in on the meme pools),
// so reviews are few, adjustments are partial, and the deadband is wide.
//
//   Seed (first tradable batch): equal weight in every priced symbol at ~97%
//   gross. The dial below then reshapes a live book instead of building one
//   from cash.
//
//   Scheduled reviews at bars 12, 36 and 60, plus event-driven reviews
//   (at most one per 10 bars, from bar 8) when the universe index moves
//   fast: 6-bar momentum below -2.5% while gross exposure is above 60%
//   (de-risk now, do not wait for the schedule), or above +1.5% while gross
//   is below 55% (re-risk into a V-recovery instead of watching it).
//   At each review:
//     * Market dial: gross exposure is an asymmetric continuous function of
//       the equal-weight universe index's 12-bar momentum and breadth (the
//       share of symbols above their own 12-bar mean). Near zero momentum
//       gross sits around 88-92%; it rises to ~97% in a confirmed rise and
//       falls steeply — toward ~35-45% — only when momentum is clearly
//       negative. The asymmetry is deliberate: under-investment is taxed
//       every bar by the baseline, de-risking only pays in a real fall.
//     * Risk parity inside the book: each symbol's raw weight is inversely
//       proportional to the square root of its 12-bar hourly volatility
//       (clamped). Square-root, not full inverse-vol: full inverse-vol
//       starved the high-beta memes that drive the equal-weight baseline
//       in a rally, which cost more than the extra variance saved.
//     * Momentum tilt: raw weights are multiplied by exp(10 * 12-bar
//       momentum), clamped to roughly [0.3, 3.3], so persistent leaders get
//       a real overweight and persistent laggards fade — still a tilt
//       inside a diversified book, never an all-in rotation.
//     * Weights are normalised to the dial's gross target, capped at 24%
//       per name with capped excess redistributed, and then only 70% of
//       the way from the current book to the target is actually traded
//       (partial adjustment damps noise flips between reviews).
//
//   Between reviews the book is left alone except:
//     * Trailing exit: a position closing 7% under its peak close since
//       entry is sold in full. Wide, crash insurance only.
//     * Drawdown guard (staged, each stage once): equity 12% under its peak
//       sells 55% of every position except WETH; 18% under sells the rest
//       of those. Insurance for the 25% guardrail.
//     * Trade floor (bars 24, 42, 58): if fewer than 12 fills have landed,
//       trim the weakest held name by a third and top the strongest up
//       toward 24% next batch. Seed plus reviews clear the 8-trade
//       guardrail with margin in testing; this guarantees it in a dead
//       window where the deadband might otherwise suppress every order.
//
// Execution: target-weight rebalancing with a 3.5%-of-equity deadband; sells
// in one reply, buys deferred to the next batch (sell proceeds never fund
// same-reply buys); a rejected fill re-runs the standing target on the next
// batch (bounded); max_slippage_bps 300. Deterministic: no clock, no
// randomness, no environment reads, fixed symbol order from hello.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  lookback: 12,
  fastLookback: 6,
  reviewBars: [12, 36, 60],
  eventCooldown: 10,
  deriskFastMom: -0.025,
  reriskFastMom: 0.015,
  maxWeight: 0.24,
  seedGross: 0.97,
  grossBase: 0.88,
  grossMin: 0.32,
  grossMax: 0.97,
  tiltK: 10,
  adjustFraction: 0.7,
  trail: 0.07,
  ddStages: [0.12, 0.18],
  deadbandBps: 350n,
  maxSlippageBps: 300,
  maxRetries: 3,
  floorBars: [24, 42, 58],
  floorFills: 12,
};

type Weights = Map<string, number>;

interface SymbolState {
  closes: number[];
  lastBarTime: number;
  peakClose: number;
}

class RiskParityBot {
  private symbols: string[] = [];
  private state = new Map<string, SymbolState>();
  private bar = -1;
  private seeded = false;
  private fillsLanded = 0;
  private peakEquity = 0n;
  private ddStage = 0;
  private lastReviewBar = -100;
  private deferredBuys: Weights | null = null;
  private standingTarget: Weights | null = null;
  private retries = 0;

  onBatch(state: BarsState, batch: { fills: { status: string }[] }): OrderInput[] {
    this.observe(state);
    this.fillsLanded += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];
    this.bar += 1;
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    for (const symbol of this.symbols) {
      if (this.heldQty(state, symbol) === 0n) this.sym(symbol).peakClose = 0;
    }

    if (!this.seeded) return this.seed(state);

    if (this.deferredBuys !== null) {
      const target = this.deferredBuys;
      this.deferredBuys = null;
      return this.moveToward(state, target);
    }

    const guard = this.drawdownGuard(state);
    if (guard !== null) return guard;

    const trail = this.trailingExits(state);
    if (trail.length > 0) return trail;

    if (CFG.reviewBars.includes(this.bar) || this.eventReviewDue(state)) {
      this.lastReviewBar = this.bar;
      this.retries = 0;
      this.standingTarget = this.partialAdjust(state, this.reviewTarget());
      return this.moveToward(state, this.standingTarget);
    }

    if (CFG.floorBars.includes(this.bar) && this.fillsLanded < CFG.floorFills) {
      const tranche = this.rotationTranche(state);
      if (tranche !== null) return tranche;
    }

    if (
      batch.fills.some((f) => f.status === 'rejected') &&
      this.standingTarget !== null &&
      this.retries < CFG.maxRetries
    ) {
      this.retries += 1;
      return this.moveToward(state, this.standingTarget);
    }
    return [];
  }

  // ---------------------------------------------------------- market state

  private sym(symbol: string): SymbolState {
    let s = this.state.get(symbol);
    if (s === undefined) {
      s = { closes: [], lastBarTime: -1, peakClose: 0 };
      this.state.set(symbol, s);
    }
    return s;
  }

  private observe(state: BarsState): void {
    if (this.symbols.length === 0) this.symbols = state.hello.symbols.map((s) => s.symbol);
    for (const { symbol, price_scale } of state.hello.symbols) {
      const latest = state.latest.get(symbol);
      if (latest === undefined) continue;
      const s = this.sym(symbol);
      if (s.lastBarTime === latest.t) continue;
      s.lastBarTime = latest.t;
      const close = Number(latest.c) / 10 ** price_scale;
      s.closes.push(close);
      if (this.heldQty(state, symbol) > 0n && close > s.peakClose) s.peakClose = close;
    }
  }

  private heldQty(state: BarsState, symbol: string): bigint {
    return state.positions.get(symbol)?.qty ?? 0n;
  }

  private heldValue(state: BarsState, symbol: string): bigint {
    const qty = this.heldQty(state, symbol);
    return qty === 0n ? 0n : state.value(symbol, qty);
  }

  private heldWeight(state: BarsState, symbol: string): number {
    return state.equity === 0n ? 0 : Number(this.heldValue(state, symbol)) / Number(state.equity);
  }

  private grossHeld(state: BarsState): number {
    return this.symbols.reduce((a, s) => a + this.heldWeight(state, s), 0);
  }

  private closePrice(state: BarsState, symbol: string): number | null {
    const info = state.symbols.get(symbol);
    const close = state.close(symbol);
    if (info === undefined || close === null) return null;
    return Number(close) / 10 ** info.price_scale;
  }

  private momentum(s: SymbolState, lookback: number): number {
    const n = s.closes.length;
    const back = Math.min(lookback, n - 1);
    if (back <= 0) return 0;
    return s.closes[n - 1]! / s.closes[n - 1 - back]! - 1;
  }

  private hourlyVol(s: SymbolState): number {
    const n = s.closes.length;
    let sumSq = 0;
    let count = 0;
    for (let i = Math.max(1, n - CFG.lookback); i < n; i++) {
      const r = s.closes[i]! / s.closes[i - 1]! - 1;
      sumSq += r * r;
      count += 1;
    }
    return count === 0 ? 0.01 : Math.sqrt(sumSq / count);
  }

  /** Equal-weight chained index momentum over `lookback` bars. */
  private indexMomentum(lookback: number): number {
    const histories = this.symbols.map((symbol) => this.sym(symbol).closes);
    const len = Math.min(...histories.map((h) => h.length));
    if (len < 2) return 0;
    const levels = [100];
    for (let i = 1; i < len; i++) {
      let sum = 0;
      let count = 0;
      for (const h of histories) {
        const prev = h[h.length - len + i - 1]!;
        if (prev > 0) {
          sum += h[h.length - len + i]! / prev - 1;
          count += 1;
        }
      }
      levels.push(levels[levels.length - 1]! * (1 + (count === 0 ? 0 : sum / count)));
    }
    const back = Math.min(lookback, levels.length - 1);
    return levels[levels.length - 1]! / levels[levels.length - 1 - back]! - 1;
  }

  /** Share of symbols closing above their own lookback mean. */
  private breadth(): number {
    let above = 0;
    let total = 0;
    for (const symbol of this.symbols) {
      const closes = this.sym(symbol).closes;
      if (closes.length < 4) continue;
      const window = closes.slice(-CFG.lookback);
      const mean = window.reduce((a, b) => a + b, 0) / window.length;
      total += 1;
      if (closes[closes.length - 1]! > mean) above += 1;
    }
    return total === 0 ? 0.5 : above / total;
  }

  // ---------------------------------------------------------- decisions

  private seed(state: BarsState): OrderInput[] {
    const priced = this.symbols.filter((s) => state.close(s) !== null);
    if (priced.length === 0) return [];
    this.seeded = true;
    const each = Math.min(CFG.maxWeight, CFG.seedGross / priced.length);
    const target: Weights = new Map(this.symbols.map((s) => [s, priced.includes(s) ? each : 0]));
    this.standingTarget = target;
    return this.moveToward(state, target);
  }

  private eventReviewDue(state: BarsState): boolean {
    if (this.bar < 8 || this.bar - this.lastReviewBar < CFG.eventCooldown) return false;
    const fast = this.indexMomentum(CFG.fastLookback);
    const gross = this.grossHeld(state);
    if (fast < CFG.deriskFastMom && gross > 0.6) return true;
    if (fast > CFG.reriskFastMom && gross < 0.55) return true;
    return false;
  }

  /** Asymmetric continuous gross-exposure dial. */
  private grossDial(): number {
    const mom = this.indexMomentum(CFG.lookback);
    const breadth = this.breadth();
    const momLeg =
      mom >= 0 ? 0.09 * Math.tanh(mom / 0.01) : 0.55 * Math.tanh(mom / 0.02);
    const gross = CFG.grossBase + momLeg + 0.08 * (breadth - 0.5);
    return Math.min(CFG.grossMax, Math.max(CFG.grossMin, gross));
  }

  private reviewTarget(): Weights {
    const gross = this.grossDial();
    const raw = new Map<string, number>();
    for (const symbol of this.symbols) {
      const s = this.sym(symbol);
      if (s.closes.length === 0) {
        raw.set(symbol, 0);
        continue;
      }
      const vol = Math.min(0.03, Math.max(0.002, this.hourlyVol(s)));
      const mom = this.momentum(s, CFG.lookback);
      const tilt = Math.exp(Math.max(-1.2, Math.min(1.2, CFG.tiltK * mom)));
      raw.set(symbol, tilt / Math.sqrt(vol));
    }
    return this.normalise(raw, gross);
  }

  /** Trade only part of the way from the current book to the target. */
  private partialAdjust(state: BarsState, target: Weights): Weights {
    const adjusted: Weights = new Map();
    for (const symbol of this.symbols) {
      const current = this.heldWeight(state, symbol);
      const want = target.get(symbol) ?? 0;
      adjusted.set(symbol, current + CFG.adjustFraction * (want - current));
    }
    return adjusted;
  }

  /** Scale raw weights to `gross`, capping each name and redistributing. */
  private normalise(raw: Weights, gross: number): Weights {
    const target: Weights = new Map(this.symbols.map((s) => [s, 0]));
    let remaining = gross;
    let pool = this.symbols.filter((s) => (raw.get(s) ?? 0) > 0);
    for (let round = 0; round < 4 && pool.length > 0 && remaining > 0.0001; round++) {
      const total = pool.reduce((a, s) => a + raw.get(s)!, 0);
      if (total <= 0) break;
      const next: string[] = [];
      let cappedAny = false;
      for (const symbol of pool) {
        const share = (raw.get(symbol)! / total) * remaining;
        if (share > CFG.maxWeight) {
          target.set(symbol, CFG.maxWeight);
          remaining -= CFG.maxWeight;
          cappedAny = true;
        } else {
          target.set(symbol, share);
          next.push(symbol);
        }
      }
      if (!cappedAny) break;
      pool = next;
      const uncappedTotal = pool.reduce((a, s) => a + raw.get(s)!, 0);
      if (uncappedTotal > 0) {
        for (const symbol of pool) {
          target.set(symbol, (raw.get(symbol)! / uncappedTotal) * remaining);
        }
      }
    }
    return target;
  }

  private trailingExits(state: BarsState): OrderInput[] {
    const sells: OrderInput[] = [];
    for (const symbol of this.symbols) {
      const qty = this.heldQty(state, symbol);
      if (qty === 0n) continue;
      const s = this.sym(symbol);
      const px = this.closePrice(state, symbol);
      if (px !== null && s.peakClose > 0 && px < s.peakClose * (1 - CFG.trail)) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.maxSlippageBps });
        s.peakClose = 0;
      }
    }
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }

  private drawdownGuard(state: BarsState): OrderInput[] | null {
    if (this.ddStage >= CFG.ddStages.length || this.peakEquity === 0n) return null;
    const threshold = CFG.ddStages[this.ddStage]!;
    const limit = (this.peakEquity * BigInt(Math.round((1 - threshold) * 10_000))) / BPS;
    if (state.equity >= limit) return null;
    const fraction = this.ddStage === 0 ? 55n : 100n;
    this.ddStage += 1;
    const sells: OrderInput[] = [];
    for (const symbol of this.symbols) {
      if (symbol === 'WETH') continue;
      const qty = (this.heldQty(state, symbol) * fraction) / 100n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.maxSlippageBps });
    }
    return sells.length > 0 ? sells.slice(0, state.hello.caps.max_orders_per_bar) : null;
  }

  private rotationTranche(state: BarsState): OrderInput[] | null {
    const ranked = [...this.symbols].sort(
      (a, b) => this.momentum(this.sym(b), CFG.lookback) - this.momentum(this.sym(a), CFG.lookback),
    );
    const held = ranked.filter((s) => this.heldQty(state, s) > 0n);
    if (held.length < 2 || state.equity === 0n) return null;
    const strong = held[0]!;
    const weak = held[held.length - 1]!;
    const target: Weights = new Map();
    for (const symbol of this.symbols) {
      target.set(symbol, symbol === strong ? CFG.maxWeight : this.heldWeight(state, symbol));
    }
    this.deferredBuys = target;
    this.standingTarget = target;
    const qty = (this.heldQty(state, weak) * 34n) / 100n;
    if (qty === 0n) return null;
    return [{ side: 'sell', symbol: weak, qty, max_slippage_bps: CFG.maxSlippageBps }];
  }

  // ---------------------------------------------------------- execution

  /** Orders moving the book toward target weights (fractions of equity). */
  private moveToward(state: BarsState, target: Weights): OrderInput[] {
    const { caps, fees } = state.hello;
    const deadband = (state.equity * CFG.deadbandBps) / BPS;
    const sells: OrderInput[] = [];
    const buys: { symbol: string; need: bigint }[] = [];

    for (const symbol of this.symbols) {
      if (state.close(symbol) === null) continue;
      const qty = this.heldQty(state, symbol);
      const value = this.heldValue(state, symbol);
      const want = (BigInt(Math.round((target.get(symbol) ?? 0) * 10_000)) * state.equity) / BPS;
      if (qty > 0n && value > want + deadband) {
        const sellQty = want === 0n ? qty : (qty * (value - want)) / value;
        if (sellQty > 0n) sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: CFG.maxSlippageBps });
      } else if (want > value + deadband) {
        buys.push({ symbol, need: want - value });
      }
    }

    if (sells.length > 0) {
      this.deferredBuys = buys.length > 0 ? target : null;
      return sells.slice(0, caps.max_orders_per_bar);
    }

    this.deferredBuys = null;
    const totalNeed = buys.reduce((a, b) => a + b.need, 0n);
    const scaleNum = totalNeed > state.cash ? state.cash : totalNeed;
    const orders: OrderInput[] = [];
    let cash = state.cash;
    for (const { symbol, need } of buys) {
      if (orders.length >= caps.max_orders_per_bar || cash <= 0n) break;
      let spend = totalNeed === 0n ? 0n : (need * scaleNum) / totalNeed;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: CFG.maxSlippageBps });
      cash -= spend;
    }
    return orders;
  }
}

const bot = new RiskParityBot();
await runBars({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
