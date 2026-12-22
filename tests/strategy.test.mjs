import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fillPacing, marketScore, mppmGamma10, riskGuard, sessionRamp,
  signalWeightedBasket, symbolSignal, targetBook, trancheDelta,
} from '../node/strategy.mjs';
import { base32Lower, bindNonce } from '../node/bind.mjs';

function barsFrom(closes) {
  return closes.map((close, i) => ({
    time: i, open: close, high: close * 1.001, low: close * 0.999, close, volume: 1000 + i,
  }));
}

test('rising tape produces a positive symbol signal', () => {
  const closes = Array.from({ length: 40 }, (_, i) => 100 + i * 0.08);
  assert.ok(symbolSignal(barsFrom(closes), 99.5) > 0.3);
});

test('falling tape produces a negative symbol signal', () => {
  const closes = Array.from({ length: 40 }, (_, i) => 104 - i * 0.08);
  assert.ok(symbolSignal(barsFrom(closes), 104.5) < -0.3);
});

test('market score needs breadth, not one name', () => {
  const lone = marketScore({ SPY: 0, QQQ: 0, NVDA: 1, AAPL: -1, MSFT: -1, AMZN: -1 });
  const broad = marketScore({ SPY: 0.8, QQQ: 0.8, NVDA: 0.7, AAPL: 0.6, MSFT: 0.6, AMZN: 0.5 });
  assert.ok(lone < 0);
  assert.ok(broad > 0.6);
});

test('strong agreement earns size, capped near full exposure', () => {
  const book = targetBook(1, 0.04);
  assert.equal(book.side, 'long');
  assert.ok(book.gross > 0.9 && book.gross <= 1.25);
  const weights = book.basket.reduce((a, [, w]) => a + w, 0);
  assert.ok(Math.abs(weights - 1) < 1e-9);
});

test('clear downtrend flips to the defensive inverse book', () => {
  const book = targetBook(-0.8, 0.04);
  assert.equal(book.side, 'defensive');
  assert.deepEqual(book.basket.map(([s]) => s), ['SH', 'PSQ', 'GLD', 'TLT', 'XLE']);
  assert.ok(book.gross <= 0.72);
});

test('no edge keeps a small neutral book', () => {
  const book = targetBook(0, 0.05);
  assert.equal(book.side, 'neutral');
  assert.ok(book.gross < 0.45);
});

test('high volatility shrinks gross exposure', () => {
  assert.ok(targetBook(0.8, 0.16).gross < targetBook(0.8, 0.04).gross);
});

test('drawdown guard cuts, then hard-stops', () => {
  const cut = riskGuard({ equity: 99500, peakEquity: 100000, startEquity: 100000 });
  assert.equal(cut.multiplier, 0.25);
  const stop = riskGuard({ equity: 99100, peakEquity: 100000, startEquity: 100000 });
  assert.equal(stop.hardStop, true);
  assert.equal(stop.multiplier, 0);
});

test('profit lock trims after a strong day gives some back', () => {
  const guard = riskGuard({ equity: 101050, peakEquity: 101300, startEquity: 100000 });
  assert.ok(guard.multiplier < 1);
  assert.equal(guard.hardStop, false);
});

test('tranches move a fraction of the distance', () => {
  assert.equal(trancheDelta(0, 10000, 0.30), 3000);
  assert.ok(trancheDelta(9000, 10000) < trancheDelta(0, 10000));
});

test('MPPM gamma=10 rewards steady gains over a coin flip', () => {
  const steady = mppmGamma10([0.004, 0.004]);
  const flip = mppmGamma10([0.014, -0.006]);
  assert.ok(steady > 0);
  assert.ok(steady > flip);
  assert.ok(Math.abs(mppmGamma10([0, 0])) < 1e-12);
});

test('bind nonce matches the required shape and is deterministic', () => {
  const nonce = bindNonce('predicted-stocks-race-01', 'acct-1', 'agt_example');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, bindNonce('predicted-stocks-race-01', 'acct-1', 'agt_example'));
  assert.notEqual(nonce, bindNonce('predicted-stocks-race-01', 'acct-1', 'agt_other'));
  assert.equal(base32Lower(Buffer.from('f')), 'my');
});

test('signal weighting drops names fighting the tape and renormalizes', () => {
  const basket = signalWeightedBasket(
    [['SPY', 0.5], ['NVDA', 0.25], ['JPM', 0.25]],
    { SPY: 0.5, NVDA: 0.8, JPM: -0.9 },
  );
  assert.deepEqual(basket.map(([s]) => s), ['SPY', 'NVDA']);
  assert.ok(Math.abs(basket.reduce((a, [, w]) => a + w, 0) - 1) < 1e-9);
  assert.ok(basket[1][1] > 0.25);
});

test('opening ramp earns size as the session proves itself', () => {
  assert.equal(sessionRamp(9 * 60), 0);
  assert.ok(sessionRamp(9 * 60 + 35) < sessionRamp(10 * 60));
  assert.equal(sessionRamp(11 * 60), 1);
});

test('fill pacing only loosens when the gate is at risk', () => {
  assert.equal(fillPacing(12, 15 * 60).minNotional, 900);
  assert.ok(fillPacing(4, 14 * 60 + 30).minNotional < 900);
  assert.ok(fillPacing(4, 14 * 60 + 30).fraction > fillPacing(12, 10 * 60).fraction);
});
