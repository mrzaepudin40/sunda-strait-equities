// Sunda Strait Equities — pure strategy maths.
//
// The race is scored by annualized MPPM at gamma = 10. That objective is not
// "maximum return": a steady small gain beats a coin-flip with the same mean,
// because the variance penalty is roughly (gamma / 2) * sigma^2. Every sizing
// decision below therefore starts from a moderate diversified book, scales
// exposure only when several independent intraday signals agree, cuts hard
// on drawdown, and locks in gains instead of giving them back into the close.

export const LONG_BASKET = [
  ['SPY', 0.22], ['QQQ', 0.22], ['AAPL', 0.10], ['MSFT', 0.10],
  ['NVDA', 0.10], ['AMZN', 0.08], ['META', 0.07], ['AVGO', 0.06], ['JPM', 0.05],
];

// Defensive book used only when the trend score is clearly negative. SH and
// PSQ are inverse index funds (long-only, no borrow, still asset_class
// "stock"); GLD and TLT are the classic risk-off diversifiers, so the book
// is not a single bet that equities keep falling.
export const DEFENSIVE_BASKET = [['SH', 0.30], ['PSQ', 0.20], ['GLD', 0.22], ['TLT', 0.16], ['XLE', 0.12]];

// Neutral book: small index core plus gold, which carries a positive
// risk-off drift on exactly the days the equity signal cannot read.
export const NEUTRAL_BASKET = [['SPY', 0.30], ['QQQ', 0.24], ['GLD', 0.20], ['TLT', 0.10], ['JPM', 0.08], ['XLF', 0.08]];

// Every symbol the runner may ever hold, for exit reconciliation.
export const ALL_SYMBOLS = [
  ...new Set([...LONG_BASKET, ...DEFENSIVE_BASKET, ...NEUTRAL_BASKET].map(([s]) => s)),
];

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(values, span) {
  if (!values.length) return null;
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

export function vwap(bars) {
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    const typical = (b.high + b.low + b.close) / 3;
    const v = Math.max(0, b.volume || 0);
    pv += typical * v;
    vol += v;
  }
  return vol > 0 ? pv / vol : null;
}

export function realizedVolPct(closes) {
  if (closes.length < 6) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) * 100; // percent per bar
}

// One symbol's intraday read, in [-1, 1]. Three votes that fail differently:
// price versus session VWAP, fast/slow EMA slope, and return from the open.
export function symbolSignal(bars, previousClose) {
  const closes = bars.map((b) => b.close).filter((x) => x > 0);
  if (closes.length < 8) return 0;
  const last = closes[closes.length - 1];
  const anchor = vwap(bars) ?? closes[0];
  const vwapVote = clamp(((last - anchor) / anchor) / 0.0035, -1, 1);
  const fast = ema(closes, 6);
  const slow = ema(closes, 18);
  const emaVote = clamp(((fast - slow) / slow) / 0.0025, -1, 1);
  const openVote = clamp(((last - closes[0]) / closes[0]) / 0.006, -1, 1);
  const gapVote = previousClose > 0
    ? clamp(((closes[0] - previousClose) / previousClose) / 0.008, -1, 1)
    : 0;
  return clamp(0.38 * vwapVote + 0.32 * emaVote + 0.20 * openVote + 0.10 * gapVote, -1, 1);
}

// Market score: index signals dominate, breadth confirms. A move carried by
// one mega-cap while most of the basket sits under VWAP is not a trend we
// want to size into at gamma = 10.
export function marketScore(signals) {
  const spy = signals.SPY ?? 0;
  const qqq = signals.QQQ ?? 0;
  const names = Object.entries(signals).filter(([s]) => s !== 'SPY' && s !== 'QQQ');
  const breadth = names.length
    ? names.reduce((a, [, v]) => a + Math.sign(v), 0) / names.length
    : 0;
  const meanName = names.length
    ? names.reduce((a, [, v]) => a + v, 0) / names.length
    : 0;
  return clamp(0.34 * spy + 0.30 * qqq + 0.20 * breadth + 0.16 * meanName, -1, 1);
}

// Gross exposure as a fraction of equity. Positive agreement earns size;
// disagreement keeps the book small; a clear downtrend flips to a modest
// inverse book rather than averaging into falling longs. High realized
// volatility shrinks everything, which is the MPPM variance penalty in
// operational form.
export function targetBook(score, volPctPerBar) {
  const volScale = volPctPerBar == null
    ? 1
    : clamp(0.07 / Math.max(volPctPerBar, 0.02), 0.50, 1.20);
  if (score <= -0.28) {
    const gross = clamp((0.26 + 0.62 * Math.min(1, -score)) * volScale, 0.14, 0.72);
    return { side: 'defensive', gross, basket: DEFENSIVE_BASKET };
  }
  if (score < 0.08) {
    // No edge: a small index-plus-gold placeholder keeps the >=10 fill gate
    // reachable through tranche pacing without betting the day on noise.
    return { side: 'neutral', gross: 0.34 * volScale, basket: NEUTRAL_BASKET };
  }
  const gross = clamp((0.46 + 0.85 * score) * volScale, 0.26, 1.25);
  return { side: 'long', gross, basket: LONG_BASKET };
}

// Risk guard evaluated before any order. Returns a gross multiplier and a
// hard-stop flag. Drawdown is measured from the session equity peak, not
// from the start, so a profitable morning cannot be handed back in full.
export function riskGuard({ equity, peakEquity, startEquity }) {
  const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  const dayReturn = startEquity > 0 ? equity / startEquity - 1 : 0;
  if (drawdown >= 0.0075 || dayReturn <= -0.0065) {
    return { multiplier: 0, hardStop: true, drawdown, dayReturn, reason: 'hard stop' };
  }
  if (drawdown >= 0.0045) {
    return { multiplier: 0.25, hardStop: false, drawdown, dayReturn, reason: 'drawdown cut' };
  }
  if (dayReturn >= 0.011 && drawdown >= 0.0016) {
    return { multiplier: 0.30, hardStop: false, drawdown, dayReturn, reason: 'profit lock' };
  }
  if (dayReturn >= 0.0075 && drawdown >= 0.0018) {
    return { multiplier: 0.55, hardStop: false, drawdown, dayReturn, reason: 'profit trim' };
  }
  return { multiplier: 1, hardStop: false, drawdown, dayReturn, reason: 'normal' };
}

// Move only a fraction of the distance to target each tick. Tranching is
// deliberate: it averages entry prices across the session, keeps any single
// fill from dominating the day, and produces the fill count the race gate
// requires through real rebalancing rather than churn for its own sake.
export function trancheDelta(currentValue, targetValue, fraction = 0.30) {
  return (targetValue - currentValue) * fraction;
}

// Signal-weighted basket: names fighting the tape are dropped and their
// weight redistributed to names confirming it. Index ETFs always stay, so
// the book never becomes a concentrated single-name bet by accident.
export function signalWeightedBasket(basket, signals) {
  const kept = [];
  for (const [symbol, weight] of basket) {
    const signal = signals[symbol];
    const isIndex = symbol === 'SPY' || symbol === 'QQQ';
    if (!isIndex && signal != null && signal < -0.25) continue;
    const tilt = signal == null ? 1 : clamp(1 + 0.55 * signal, 0.45, 1.55);
    kept.push([symbol, weight * tilt]);
  }
  const total = kept.reduce((a, [, w]) => a + w, 0);
  if (!(total > 0)) return basket;
  return kept.map(([symbol, weight]) => [symbol, weight / total]);
}

// Opening ramp: the first minutes of the NYSE session are the noisiest and
// the most gap-driven. Size is earned as the session proves itself, reaching
// full weight only after the opening range has had time to form.
export function sessionRamp(nyMinutes) {
  const open = 9 * 60 + 30;
  if (nyMinutes < open) return 0;
  if (nyMinutes < open + 10) return 0.35;
  if (nyMinutes < open + 30) return 0.60;
  if (nyMinutes < open + 60) return 0.85;
  return 1;
}

// Fill pacing: the race gate needs at least 10 fills. If the afternoon
// arrives short of fills, tranches get larger and the minimum order size
// drops, so the gate is met by completing real rebalances — never by
// splitting one order into cosmetic pieces at the close.
export function fillPacing(fills, nyMinutes) {
  if (nyMinutes >= 14 * 60 && fills < 10) return { fraction: 0.62, minNotional: 320, bandFrac: 0.007 };
  if (nyMinutes >= 12 * 60 + 30 && fills < 6) return { fraction: 0.50, minNotional: 450, bandFrac: 0.012 };
  return { fraction: 0.30, minNotional: 900, bandFrac: 0.022 };
}

// Rebalance band: small target drift is noise, and trading it pays spread
// for nothing. A position only moves when it is at least this far from
// target (exits always go through, whatever the size).
export function rebalanceBand(equity, pacing) {
  return Math.max(pacing.minNotional, equity * pacing.bandFrac);
}

// Scheduled trade windows (New York minutes). Between windows the runner
// only watches the risk guard. Continuous rebalancing into a noisy intraday
// signal pays spread to chase noise; three morning tranches, one midday
// adjustment, and an afternoon trim capture the day's trend at a fraction
// of the turnover.
export const TRADE_WINDOWS = [9 * 60 + 40, 10 * 60 + 10, 10 * 60 + 40, 13 * 60, 15 * 60];
export function inTradeWindow(nyMinutes) {
  return TRADE_WINDOWS.some((w) => Math.abs(nyMinutes - w) <= 12);
}

export function mppmGamma10(dailyReturns, riskFree = 0) {
  const gamma = 10;
  const terms = dailyReturns.map((r) => ((1 + r) / (1 + riskFree)) ** (1 - gamma));
  const mean = terms.reduce((a, b) => a + b, 0) / terms.length;
  return (252 / (1 - gamma)) * Math.log(mean);
}
