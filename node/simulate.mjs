// Sunda Strait Equities — prior-session sanity simulation.
//
// Replays the signal/sizing rules over the last five NYSE sessions of
// public 5-minute bars, one decision every 30 minutes, with a 2bp cost per
// dollar traded. This is not a backtest claim and it tunes nothing: it is a
// smoke test that the rules produce sane exposure, fill counts, and drawdown
// on real tapes before they are trusted live. Past sessions do not predict
// the race session; MPPM(γ=10) is reported because that is the objective.

import {
  ALL_SYMBOLS, fillPacing, marketScore, mppmGamma10, realizedVolPct, rebalanceBand,
  inTradeWindow, sessionRamp, signalWeightedBasket, symbolSignal, targetBook,
} from './strategy.mjs';

async function fetchWeek(symbol) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/'
    + `${encodeURIComponent(symbol)}?interval=5m&range=5d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`bars HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const q = result?.indicators?.quote?.[0] || {};
  const bars = [];
  (result?.timestamp || []).forEach((time, i) => {
    const close = q.close?.[i];
    if (close > 0) {
      bars.push({
        time, open: q.open?.[i] ?? close, high: q.high?.[i] ?? close,
        low: q.low?.[i] ?? close, close, volume: q.volume?.[i] ?? 0,
      });
    }
  });
  return bars;
}

function nyDateAndMinutes(epochSeconds) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(epochSeconds * 1000));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')),
  };
}

const data = new Map();
for (const symbol of ALL_SYMBOLS) {
  try { data.set(symbol, await fetchWeek(symbol)); }
  catch (err) { console.warn(`skip ${symbol}: ${err.message}`); }
}

const spyBars = data.get('SPY') || [];
const sessions = [...new Set(spyBars.map((b) => nyDateAndMinutes(b.time).date))].sort();
const dailyReturns = [];

for (const session of sessions) {
  let cash = 100000;
  let equity = cash;
  let peak = equity;
  let maxDrawdown = 0;
  let fills = 0;
  const holdings = new Map(); // symbol -> dollars
  const cache = new Map();
  const dayBars = (symbol) => {
    if (!cache.has(symbol)) {
      cache.set(symbol, (data.get(symbol) || [])
        .filter((b) => nyDateAndMinutes(b.time).date === session));
    }
    return cache.get(symbol);
  };
  const previousClose = (symbol) => {
    const before = (data.get(symbol) || [])
      .filter((b) => nyDateAndMinutes(b.time).date < session);
    return before.length ? before[before.length - 1].close : null;
  };

  const stamps = dayBars('SPY').map((b) => b.time).filter((_, i) => i % 6 === 5);
  for (const stamp of stamps) {
    const { minutes } = nyDateAndMinutes(stamp);
    if (!inTradeWindow(minutes) && minutes < 15 * 60 + 42) continue;
    // Mark holdings to the latest close at or before this decision time.
    const priceAt = (symbol) => {
      const bars = dayBars(symbol).filter((b) => b.time <= stamp);
      return bars.length ? bars[bars.length - 1] : null;
    };
    for (const [symbol, dollars] of holdings) {
      const bar = priceAt(symbol);
      const prev = holdings.get(`${symbol}:price`);
      if (bar && prev > 0) holdings.set(symbol, dollars * (bar.close / prev));
      if (bar) holdings.set(`${symbol}:price`, bar.close);
    }
    const invested = [...holdings.entries()]
      .filter(([k]) => !k.endsWith(':price')).reduce((a, [, v]) => a + v, 0);
    equity = cash + invested;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);

    const signals = {};
    for (const symbol of ALL_SYMBOLS) {
      const bars = dayBars(symbol).filter((b) => b.time <= stamp);
      signals[symbol] = symbolSignal(bars, previousClose(symbol));
    }
    const score = marketScore(signals);
    const spyCloses = dayBars('SPY').filter((b) => b.time <= stamp).map((b) => b.close);
    const book = minutes >= 15 * 60 + 42
      ? { side: 'flat', gross: 0, basket: [] }
      : targetBook(score, realizedVolPct(spyCloses));
    const gross = book.gross * sessionRamp(minutes);
    const basket = signalWeightedBasket(book.basket, signals);
    const targets = new Map(basket.map(([s, w]) => [s, equity * gross * w]));
    const pacing = fillPacing(fills, minutes);
    for (const symbol of new Set([...targets.keys(), ...[...holdings.keys()].filter((k) => !k.endsWith(':price'))])) {
      const current = holdings.get(symbol) || 0;
      const target = targets.get(symbol) || 0;
      const delta = target === 0 ? -current : (target - current) * pacing.fraction;
      if (target !== 0 && Math.abs(target - current) < rebalanceBand(equity, pacing)) continue;
      if (Math.abs(delta) < 1) continue;
      cash -= delta + Math.abs(delta) * 0.0002; // trade + 2bp trading cost
      holdings.set(symbol, current + delta);
      const bar = priceAt(symbol);
      if (bar) holdings.set(`${symbol}:price`, bar.close);
      fills += 1;
    }
  }
  const invested = [...holdings.entries()]
    .filter(([k]) => !k.endsWith(':price')).reduce((a, [, v]) => a + v, 0);
  equity = cash + invested;
  const dayReturn = equity / 100000 - 1;
  dailyReturns.push(dayReturn);
  console.log(`${session}: return=${(dayReturn * 100).toFixed(3)}% fills=${fills}`
    + ` maxDD=${(maxDrawdown * 100).toFixed(3)}% residualInvested=$${invested.toFixed(0)}`);
}
console.log(`sessions=${dailyReturns.length} MPPM(gamma=10)=${mppmGamma10(dailyReturns).toFixed(4)}`);
