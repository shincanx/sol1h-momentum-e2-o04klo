// Solana 1H Momentum Rotation Top-3 (entry e2, aggressive rotation angle).
//
// Idea in one line: every 4 hourly bars, rank the 7 Solana-ecosystem symbols by
// volatility-normalised relative strength over 3h / 6h / 12h, hold the top 3 at
// 25% of equity each (75% deployed) while breadth is positive, step down to the
// top 2 (50%) when breadth is weak, and sit in cash only when breadth collapses
// to zero. A 3% per-position stop and a latched 4% equity drawdown brake bound
// the downside; the brake sells everything, pauses 12 bars, then re-enters at
// half size (top 2, 12.5% cap) for the rest of the window, so a V-shaped final
// window is not watched from the sidelines and the 8-trade guardrail stays
// reachable even if the brake fires early.
//
// Why volatility-normalised: raw 12h return ranking systematically picks the
// wildest memecoin, whose hourly sigma can be 3x SOL's. Dividing each horizon
// return by sigma*sqrt(horizon) ranks "how many sigmas did it move" instead of
// "how far did it move", which keeps steady climbers (SOL, JITOSOL, WETH) in
// contention with lottery tickets and makes the 3/6/12h horizons comparable.
// Horizon weights are 0.5 / 0.3 / 0.2: the 3h leg reacts first, the 12h leg
// vetoes one-bar spikes. Early in the window, before 12 bars of history exist,
// whichever horizons are available are used with renormalised weights, so the
// bot can be deployed from bar 3 instead of donating the first half day.
//
// Breadth is the share of symbols whose blended score is positive. At 3/7 or
// better the book is top-3; at 1-2/7 it is top-2; at 0/7 the target is cash.
// Only positive-score symbols are ever bought, so a "top 3" in a falling tape
// can legitimately be a top 1. Hysteresis: a held symbol ranked one place
// below the cut is kept unless the challenger beats its score by more than
// 25%, and position sizes are only corrected when they drift at least 25%
// from target (buy below 75% of target, trim above 125%). Both rules exist
// to stop fee churn: at 10bps fee + 5bps slippage + pool impact, rotating
// the whole book every rebalance would burn roughly 0.15% of equity a turn.
// The challenger must clear both a 25% relative gap and a 0.25-sigma absolute
// gap: near zero, a 25% relative gap is noise (0.04 vs 0.05 sigma), and
// rotating on noise is exactly the churn the hysteresis exists to prevent.
// Rolling 72h windows over the dev tape preferred this combined margin to
// the relative-only rule (better mean and worst window, same dev score).
//
// Protocol: agent-fun/bars-replay/v1, spoken directly with node:readline only
// (no vendored shim, no dependencies). Orders decided on bar k fill at bar
// k+1's open; a sell's proceeds never fund a buy in the same reply, so after
// any sell reply the next bar re-ranks and buys with the proceeds in cash.
// Fully deterministic: no clock, no environment, no randomness; ties in the
// ranking break by symbol name. Amounts are integer micro-USDC (quote scale
// from hello), quantities are integer units at each symbol's qty scale.

import { createInterface } from 'node:readline';

// ---- strategy constants (the e2 parameter set) ------------------------------
const HORIZONS = [3, 6, 12]; // lookback bars for the relative-strength score
const HORIZON_WEIGHTS = [0.5, 0.3, 0.2]; // 3h reacts, 12h vetoes spikes
const TOP_N = 3; // names held while breadth is positive
const WEAK_TOP_N = 2; // names held while breadth is weak (1-2 of 7 positive)
const CAP = 0.25; // per-name cap: 3 x 25% = 75% deployed, 2 x 25% = 50%
const REBALANCE_BARS = 4; // re-rank every 4 hourly bars
const DRIFT = 0.25; // only resize / rotate past a 25% drift or score gap
const SCORE_MARGIN = 0.25; // absolute sigma gap a challenger must also clear
const STOP = 0.03; // per-position stop: close 3% under average cost exits
const DD_BRAKE = 0.04; // equity 4% under its peak triggers the brake
const BRAKE_PAUSE_BARS = 12; // cash pause after the brake fires
const SIGMA_FLOOR = 0.0015; // hourly sigma floor so quiet symbols cannot explode the score
const MAX_SLIPPAGE_BPS = 1000; // wide enough that hourly gaps still fill

// ---- wire shapes (only the fields this bot reads) ---------------------------
interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[]; fills: unknown[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
interface Order {
  side: 'buy' | 'sell'; client_id: string; symbol: string;
  notional_quote_units?: string; qty?: string; max_slippage_bps: number;
}

// ---- state ------------------------------------------------------------------
let hello: Hello | null = null;
let warmupBars = 0;
const scales = new Map<string, HelloSymbol>();
const history = new Map<string, number[]>(); // closes in USDC, oldest first
const latestClose = new Map<string, number>();
let nextRebalance = 0; // first seq allowed to re-rank (set on hello)
let peakEquity = 0; // running equity peak in USDC, for the drawdown brake
let brakeLatched = false; // true forever once the 4% brake has fired
let brakeSeq = -1; // seq at which the brake fired (pause measured from here)
let orderCounter = 0; // deterministic client ids o1, o2, ...

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

/** Close price of a bar in plain USDC (price_scale is a power of ten). */
function barPrice(symbol: string, rawClose: string): number {
  const meta = scales.get(symbol);
  const scale = meta === undefined ? 0 : meta.price_scale;
  return Number(rawClose) / 10 ** scale;
}

/** Current USDC value of a held position at the latest close. */
function positionValue(pos: Position): number {
  const meta = scales.get(pos.symbol);
  const close = latestClose.get(pos.symbol);
  if (meta === undefined || close === undefined) return 0;
  return (Number(pos.qty) / 10 ** meta.qty_scale) * close;
}

/** Average cost price in USDC per unit, fees included, from the harness cost. */
function averageCost(pos: Position): number {
  const meta = scales.get(pos.symbol);
  if (meta === undefined) return 0;
  const units = Number(pos.qty) / 10 ** meta.qty_scale;
  if (units <= 0) return 0;
  const quoteScale = hello === null ? 6 : hello.capital.quote_scale;
  return Number(pos.cost_quote_units) / 10 ** quoteScale / units;
}

/**
 * Volatility-normalised relative strength for one symbol, or null when fewer
 * than 3 bars of history exist. Sigma is the population stdev of the last 12
 * hourly log returns (fewer early on), floored so a pinned stablecoin-like
 * series cannot produce an infinite score from a one-tick move.
 */
function scoreOf(symbol: string): number | null {
  const closes = history.get(symbol);
  if (closes === undefined || closes.length <= HORIZONS[0]) return null;
  const last = closes[closes.length - 1];
  const returns: number[] = [];
  for (let i = Math.max(1, closes.length - 12); i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) returns.push(Math.log(closes[i] / closes[i - 1]));
  }
  let sigma = SIGMA_FLOOR;
  if (returns.length >= 2) {
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance = returns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / returns.length;
    sigma = Math.max(Math.sqrt(variance), SIGMA_FLOOR);
  }
  let blended = 0;
  let weightSum = 0;
  for (let k = 0; k < HORIZONS.length; k += 1) {
    const h = HORIZONS[k];
    if (closes.length <= h) continue; // horizon not available yet (early bars)
    const then = closes[closes.length - 1 - h];
    if (then <= 0) continue;
    const horizonReturn = last / then - 1;
    blended += HORIZON_WEIGHTS[k] * (horizonReturn / (sigma * Math.sqrt(h)));
    weightSum += HORIZON_WEIGHTS[k];
  }
  return weightSum > 0 ? blended / weightSum : null;
}

/** Sell order for a whole position (stops, brake, rotation exits). */
function sellAll(pos: Position): Order {
  return {
    side: 'sell', client_id: nextClientId(), symbol: pos.symbol,
    qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

/**
 * Decide one batch. Order of checks matters: the drawdown brake outranks
 * stops, stops outrank the scheduled rebalance, and during warm-up or the
 * brake pause the bot only records history.
 */
function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  const quoteScale = hello.capital.quote_scale;
  const cash = Number(batch.account.cash_quote_units) / 10 ** quoteScale;
  const equity = Number(batch.account.equity_quote_units) / 10 ** quoteScale;
  const positions = batch.account.positions;
  const held = new Map(positions.map((p) => [p.symbol, p]));

  if (batch.seq < warmupBars) return []; // warm-up: history only, orders rejected anyway
  if (equity > peakEquity) peakEquity = equity;

  // Latched drawdown brake: equity 4% under its peak sells the whole book,
  // pauses 12 bars in cash, then trades at half size for the rest of the run.
  if (!brakeLatched && positions.length > 0 && peakEquity > 0 && equity <= peakEquity * (1 - DD_BRAKE)) {
    brakeLatched = true;
    brakeSeq = batch.seq;
    return positions.map(sellAll);
  }
  if (brakeLatched && batch.seq - brakeSeq < BRAKE_PAUSE_BARS) return [];

  // Per-position 3% stop, checked every bar, not just on rebalance bars.
  const stopped = positions.filter((p) => {
    const close = latestClose.get(p.symbol);
    const cost = averageCost(p);
    return close !== undefined && cost > 0 && close <= cost * (1 - STOP);
  });
  if (stopped.length > 0) return stopped.map(sellAll);

  if (batch.seq < nextRebalance) return [];

  // Rank every symbol with enough history; ties break by symbol name so the
  // two grading executions agree byte for byte.
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of hello.symbols) {
    const score = scoreOf(symbol);
    if (score !== null) scored.push({ symbol, score });
  }
  if (scored.length === 0) return []; // not even 3 bars yet; try again next bar
  scored.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  const scoreBySymbol = new Map(scored.map((x) => [x.symbol, x.score]));
  const rankBySymbol = new Map(scored.map((x, i) => [x.symbol, i]));

  // Breadth decides deployment: >=3/7 positive -> top 3, 1-2/7 -> top 2,
  // 0/7 -> cash. After the brake the book is permanently one name smaller.
  const breadth = scored.filter((x) => x.score > 0).length;
  const effTop = brakeLatched ? WEAK_TOP_N : TOP_N;
  const effCap = brakeLatched ? CAP / 2 : CAP;
  let want: string[] = [];
  if (breadth >= 3) want = scored.slice(0, effTop).map((x) => x.symbol);
  else if (breadth >= 1) want = scored.slice(0, Math.min(WEAK_TOP_N, effTop)).map((x) => x.symbol);
  want = want.filter((s) => (scoreBySymbol.get(s) ?? 0) > 0); // never buy a falling name

  // Hysteresis: a held name one rank below the cut survives unless the
  // challenger taking its slot beats its score by more than the drift band.
  for (const pos of positions) {
    if (want.length === 0 || want.includes(pos.symbol)) continue;
    const rank = rankBySymbol.get(pos.symbol);
    const ownScore = scoreBySymbol.get(pos.symbol) ?? 0;
    if (rank === undefined || ownScore <= 0) continue;
    if (rank < want.length + 1) {
      const challenger = want[want.length - 1];
      const challengerScore = scoreBySymbol.get(challenger) ?? 0;
      if (challengerScore <= ownScore * (1 + DRIFT) + SCORE_MARGIN) want[want.length - 1] = pos.symbol;
    }
  }

  // Exits and trims first; buys wait for the next bar so sell proceeds are
  // actually in cash (the harness never lets a sell fund a same-reply buy).
  const sells: Order[] = [];
  for (const pos of positions) {
    if (!want.includes(pos.symbol)) {
      sells.push(sellAll(pos));
    } else {
      const value = positionValue(pos);
      const target = effCap * equity;
      if (value > target * (1 + DRIFT) && value > 0) {
        const keepFraction = target / value;
        const sellQty = BigInt(Math.floor(Number(pos.qty) * (1 - keepFraction)));
        if (sellQty > 0n) {
          sells.push({
            side: 'sell', client_id: nextClientId(), symbol: pos.symbol,
            qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
  }
  if (sells.length > 0) {
    nextRebalance = batch.seq + 1; // re-rank tomorrow-bar with proceeds in hand
    return sells.slice(0, hello.caps.max_orders_per_bar);
  }

  // Buys: top each wanted name up to its cap, but only when it has drifted at
  // least 25% under target; respect the harness weight cap and min notional.
  nextRebalance = batch.seq + REBALANCE_BARS;
  const minNotional = Number(hello.fees.min_notional_quote_units) / 10 ** quoteScale;
  const weightCap = (hello.caps.max_weight_bps / 10000) * equity;
  const planned: { symbol: string; amount: number }[] = [];
  for (const symbol of want) {
    const current = held.has(symbol) ? positionValue(held.get(symbol) as Position) : 0;
    const target = Math.min(effCap * equity, weightCap);
    if (current < target * (1 - DRIFT)) {
      const amount = target - current;
      if (amount >= minNotional) planned.push({ symbol, amount });
    }
  }
  const totalPlanned = planned.reduce((a, p) => a + p.amount, 0);
  const cashScale = totalPlanned > cash && totalPlanned > 0 ? cash / totalPlanned : 1;
  const buys: Order[] = [];
  for (const plan of planned) {
    const amountUsdc = plan.amount * cashScale;
    if (amountUsdc < minNotional) continue;
    const micro = BigInt(Math.floor(amountUsdc * 10 ** quoteScale));
    if (micro <= 0n) continue;
    buys.push({
      side: 'buy', client_id: nextClientId(), symbol: plan.symbol,
      notional_quote_units: micro.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return buys.slice(0, hello.caps.max_orders_per_bar);
}

// ---- line loop ---------------------------------------------------------------
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) {
      scales.set(s.symbol, s);
      history.set(s.symbol, []);
    }
    peakEquity = Number(hello.capital.quote_units) / 10 ** hello.capital.quote_scale;
    nextRebalance = warmupBars;
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    for (const bar of batch.bars) {
      const price = barPrice(bar.symbol, bar.c);
      latestClose.set(bar.symbol, price);
      const closes = history.get(bar.symbol) ?? [];
      closes.push(price);
      history.set(bar.symbol, closes);
    }
    // Symbols missing a bar this batch carry their last close forward so the
    // lookback windows stay aligned across the universe.
    if (hello !== null) {
      for (const { symbol } of hello.symbols) {
        const closes = history.get(symbol) ?? [];
        if (closes.length < batch.seq + 1 && closes.length > 0) {
          closes.push(closes[closes.length - 1]);
          history.set(symbol, closes);
        }
      }
    }
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
