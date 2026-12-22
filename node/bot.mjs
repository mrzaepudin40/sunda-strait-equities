// Sunda Strait Equities — live paper-trading runner for predicted.gg.
//
// Runs on the entrant's own machine during the NYSE session. It reads public
// 5-minute bars for signal generation (predicted.gg serves no quotes by
// design), reads the paper account and positions from predicted.gg, and
// places tagged market orders that move the book a tranche at a time toward
// the strategy target. Every race order carries client_order_id
// mf1.<commit8>.<n> with a persisted, monotonically increasing counter, so a
// restart can never reuse an id or lose the tagged-order share.
//
// Environment (never commit any of these):
//   CT_API_KEY     predicted.gg agent API key
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA
//   STATE_FILE     local JSON state path (counter, peak equity, fills)
//   DRY_RUN=1      print intended orders without placing them
//   FORCE_FLATTEN=1  sell every position this tick, then stop
//
// Usage: node node/bot.mjs --once

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ALL_SYMBOLS, fillPacing, marketScore, realizedVolPct, rebalanceBand, riskGuard,
  inTradeWindow, sessionRamp, signalWeightedBasket, symbolSignal, targetBook, trancheDelta,
} from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.STATE_FILE || '.sunda-state.json';
const DRY_RUN = process.env.DRY_RUN === '1';
const FORCE_FLATTEN = process.env.FORCE_FLATTEN === '1';
// Minimum tranche size comes from fillPacing(): $650 normally, lower only
// when the afternoon fill gate needs completing real rebalances.

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fall through */ }
  }
  return { counter: 0, peakEquity: 0, startEquity: 0, fills: 0, stopped: false, log: [] };
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE) || '.', { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return body;
}

// Public 5-minute bars, regular session only, for the signal basket.
async function fetchBars(symbol) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/'
    + `${encodeURIComponent(symbol)}?interval=5m&range=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`bars HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`no bars for ${symbol}`);
  const q = result.indicators?.quote?.[0] || {};
  const bars = [];
  const stamps = result.timestamp || [];
  for (let i = 0; i < stamps.length; i++) {
    const close = q.close?.[i];
    if (!(close > 0)) continue;
    bars.push({
      time: stamps[i],
      open: q.open?.[i] ?? close,
      high: q.high?.[i] ?? close,
      low: q.low?.[i] ?? close,
      close,
      volume: q.volume?.[i] ?? 0,
    });
  }
  return { bars, previousClose: result.meta?.previousClose ?? null };
}

// Minutes since midnight in New York, whatever the host timezone is.
function newYorkMinutes(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  return hour * 60 + minute;
}

async function placeOrder(state, order) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const payload = { client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', ...order };
  if (DRY_RUN) {
    console.log(`[dry-run] ${JSON.stringify(payload)}`);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
  const status = accepted?.order?.status || 'accepted';
  const filledQty = Number(accepted?.order?.filled_qty || 0);
  if (filledQty > 0 || status === 'filled') state.fills += 1;
  console.log(`${payload.side} ${payload.symbol} ${payload.notional ? '$' + payload.notional : payload.qty}`
    + ` id=${clientOrderId} status=${status} filled=${filledQty}`);
  return { clientOrderId, status, filledQty };
}

async function tick() {
  const state = loadState();
  const account = await api('/v1/account');
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  if (!state.startEquity) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity || 0, equity);

  const positionsDoc = await api('/v1/positions');
  const positions = new Map();
  for (const p of positionsDoc.items || []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty || 0),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
      value: p.market_value != null ? Number(p.market_value) : null,
    });
  }

  const ny = newYorkMinutes();
  const flattenWindow = ny >= 15 * 60 + 42; // lock the day before the close
  const guard = riskGuard({ equity, peakEquity: state.peakEquity, startEquity: state.startEquity });

  let targets = new Map();
  let score = null;
  let book = null;
  const monitoringOnly = !inTradeWindow(ny) && !FORCE_FLATTEN && !flattenWindow && !guard.hardStop;
  if (monitoringOnly) {
    console.log(`equity=$${equity.toFixed(2)} monitoring only (outside trade windows)`
      + ` dd=${(guard.drawdown * 100).toFixed(3)}% day=${(guard.dayReturn * 100).toFixed(3)}% fills=${state.fills}`);
    state.log.push({ at: new Date().toISOString(), equity, score: null, side: 'monitor', fills: state.fills, counter: state.counter });
    saveState(state);
    return;
  }
  if (!FORCE_FLATTEN && !flattenWindow && !guard.hardStop && !state.stopped) {
    const signals = {};
    let spyVol = null;
    for (const symbol of ALL_SYMBOLS) {
      try {
        const { bars, previousClose } = await fetchBars(symbol);
        signals[symbol] = symbolSignal(bars, previousClose);
        if (symbol === 'SPY') spyVol = realizedVolPct(bars.map((b) => b.close));
      } catch (err) {
        console.warn(`signal unavailable for ${symbol}: ${err.message}`);
        signals[symbol] = 0;
      }
    }
    score = marketScore(signals);
    book = targetBook(score, spyVol);
    const gross = book.gross * guard.multiplier * sessionRamp(ny);
    const basket = signalWeightedBasket(book.basket, signals);
    for (const [symbol, weight] of basket) {
      targets.set(symbol, equity * gross * weight);
    }
    console.log(`equity=$${equity.toFixed(2)} score=${score.toFixed(3)} side=${book.side}`
      + ` gross=${(gross * 100).toFixed(1)}% guard=${guard.reason}`
      + ` dd=${(guard.drawdown * 100).toFixed(3)}% day=${(guard.dayReturn * 100).toFixed(3)}%`);
  } else {
    console.log(`equity=$${equity.toFixed(2)} flattening (force=${FORCE_FLATTEN}`
      + ` window=${flattenWindow} hardStop=${guard.hardStop} stopped=${state.stopped})`);
    if (guard.hardStop) state.stopped = true;
  }

  // Symbols to reconcile: everything targeted plus everything held, so a
  // regime flip always exits the old book instead of stacking on top of it.
  const symbols = new Set([...targets.keys(), ...positions.keys()]);
  for (const symbol of symbols) {
    const pos = positions.get(symbol) || { qty: 0, mark: null, value: 0 };
    const currentValue = pos.value ?? (pos.mark != null ? pos.qty * pos.mark : 0);
    const targetValue = targets.get(symbol) || 0;
    const flattening = targetValue === 0;
    const pacing = fillPacing(state.fills, ny);
    const delta = flattening ? -currentValue : trancheDelta(currentValue, targetValue, pacing.fraction);
    if (!flattening && Math.abs(targetValue - currentValue) < rebalanceBand(equity, pacing)) continue;
    if (delta > 0) {
      await placeOrder(state, { symbol, side: 'buy', type: 'market', notional: delta.toFixed(2) });
    } else if (pos.qty > 0 && currentValue > 0) {
      const sellValue = Math.min(currentValue, -delta);
      const sellQty = flattening || sellValue >= currentValue * 0.985
        ? pos.qty
        : pos.qty * (sellValue / currentValue);
      if (sellQty > 0) {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: sellQty.toFixed(9) });
      }
    }
    saveState(state); // persist the counter after every accepted order
  }

  state.log.push({
    at: new Date().toISOString(), equity, score,
    side: book?.side ?? 'flat', fills: state.fills, counter: state.counter,
  });
  saveState(state);
  console.log(`tick done: orders=${state.counter} fills=${state.fills}`);
}

tick().catch((err) => {
  console.error(`tick failed: ${err.message}`);
  process.exit(1);
});
