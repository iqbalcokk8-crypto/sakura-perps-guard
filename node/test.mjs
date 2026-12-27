// Offline tests for Sakura Perps Guard: no network, no orders, no key.
// Run: node test.mjs   (exit 0 only when every check passes)

import assert from 'node:assert/strict';
import { computeTargets, guardDecision, momentumScore, planOrders, RISK } from './bot.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const rising = Array.from({ length: 140 }, (_, i) => 100 * Math.exp(0.0012 * i));
const falling = Array.from({ length: 140 }, (_, i) => 100 * Math.exp(-0.0012 * i));
const flat = Array.from({ length: 140 }, () => 100);

check('rising closes give a strong positive score', () => {
  const s = momentumScore(rising);
  assert.ok(s && s.score > 0.5, `score=${s?.score}`);
});

check('falling closes give a strong negative score (short side exists)', () => {
  const s = momentumScore(falling);
  assert.ok(s && s.score < -0.5, `score=${s?.score}`);
});

check('flat closes stay inside the deadband', () => {
  const s = momentumScore(flat);
  assert.ok(s && Math.abs(s.score) < RISK.deadband, `score=${s?.score}`);
});

check('one candle removed still scores; too-short history refuses', () => {
  assert.ok(momentumScore(rising.slice(1)) !== null);
  assert.equal(momentumScore(rising.slice(0, 50)), null);
  assert.equal(momentumScore([...rising.slice(0, 139), NaN]), null);
});

const signals = new Map([
  ['BTC-PERP.HYPERLIQUID', { score: 0.9, dailyVol: 0.025 }],
  ['ETH-PERP.HYPERLIQUID', { score: 0.7, dailyVol: 0.03 }],
  ['SOL-PERP.HYPERLIQUID', { score: -0.8, dailyVol: 0.04 }],
  ['HYPE-PERP.HYPERLIQUID', { score: 0.05, dailyVol: 0.05 }],
]);

check('targets respect gross cap, per-coin caps and the deadband', () => {
  const t = computeTargets(signals);
  const gross = [...t.values()].reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(gross <= RISK.maxGrossFrac + 1e-9, `gross=${gross}`);
  assert.ok(gross > 1.2, `gross=${gross} should actually deploy`);
  assert.ok(Math.abs(t.get('BTC-PERP.HYPERLIQUID')) <= 0.7 + 1e-9);
  assert.ok(t.get('SOL-PERP.HYPERLIQUID') < 0, 'SOL target is short');
  assert.equal(t.get('HYPE-PERP.HYPERLIQUID'), 0, 'weak HYPE stays flat');
});

check('high BTC volatility shrinks the book', () => {
  const calm = computeTargets(signals);
  const wild = new Map(signals);
  wild.set('BTC-PERP.HYPERLIQUID', { score: 0.9, dailyVol: 0.06 });
  const grossOf = (t) => [...t.values()].reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(grossOf(computeTargets(wild)) < grossOf(calm));
});

const equity = 100000;
const prices = new Map([
  ['BTC-PERP.HYPERLIQUID', 50000],
  ['ETH-PERP.HYPERLIQUID', 1600],
  ['SOL-PERP.HYPERLIQUID', 60],
  ['HYPE-PERP.HYPERLIQUID', 70],
]);

check('initial deployment chunks every order under 22% of equity', () => {
  const orders = planOrders({
    equity,
    positions: new Map(),
    targets: computeTargets(signals),
    prices,
  });
  assert.ok(orders.length >= 4, `orders=${orders.length}`);
  for (const o of orders) {
    assert.ok(o.estNotionalUsd <= RISK.maxOrderFrac * equity + 1, JSON.stringify(o));
    assert.ok(Number(o.qty) > 0);
  }
  assert.ok(orders.some((o) => o.symbol.startsWith('SOL') && o.side === 'sell'));
});

check('a dropped fill is retried next tick instead of holding forever', () => {
  const targets = computeTargets(signals);
  // Pretend only BTC filled; ETH/SOL are still flat against live targets.
  const positions = new Map([
    ['BTC-PERP.HYPERLIQUID', { qty: targets.get('BTC-PERP.HYPERLIQUID') * equity / 50000, qtyText: '1.2' }],
  ]);
  const orders = planOrders({ equity, positions, targets, prices });
  assert.ok(orders.some((o) => o.symbol.startsWith('ETH')), 'ETH retry planned');
  assert.ok(orders.some((o) => o.symbol.startsWith('SOL')), 'SOL retry planned');
});

check('small drift inside the rebalance band plans nothing', () => {
  const targets = new Map([['BTC-PERP.HYPERLIQUID', 0.5]]);
  const positions = new Map([['BTC-PERP.HYPERLIQUID', { qty: 1.02, qtyText: '1.02' }]]);
  const orders = planOrders({ equity, positions, targets, prices });
  assert.equal(orders.length, 0);
});

check('flatten closes longs and shorts with exact held quantities', () => {
  const positions = new Map([
    ['BTC-PERP.HYPERLIQUID', { qty: 0.4, qtyText: '0.4' }],
    ['SOL-PERP.HYPERLIQUID', { qty: -500, qtyText: '-500' }],
  ]);
  const orders = planOrders({ equity, positions, targets: new Map(), prices, flatten: true });
  const btc = orders.filter((o) => o.symbol.startsWith('BTC'));
  const sol = orders.filter((o) => o.symbol.startsWith('SOL'));
  assert.equal(btc.length, 1);
  assert.equal(btc[0].side, 'sell');
  assert.equal(btc[0].qty, '0.4');
  assert.ok(sol.length >= 1 && sol.every((o) => o.side === 'buy'));
});

check('missing price leaves that coin untouched', () => {
  const noSol = new Map(prices);
  noSol.delete('SOL-PERP.HYPERLIQUID');
  const orders = planOrders({
    equity,
    positions: new Map([['SOL-PERP.HYPERLIQUID', { qty: -500, qtyText: '-500' }]]),
    targets: new Map(),
    prices: noSol,
    flatten: true,
  });
  assert.equal(orders.filter((o) => o.symbol.startsWith('SOL')).length, 0);
});

function freshState() {
  return { utcDay: '', dayStartEquity: 0, peakEquity: 0, haltedUntilMs: 0, haltReason: '' };
}
const noonUtc = Date.UTC(2026, 11, 28, 12, 0, 0);

check('day loss stop flattens and halts until next UTC day', () => {
  const s = freshState();
  assert.equal(guardDecision(s, 100000, noonUtc).flatten, false);
  const hit = guardDecision(s, 98200, noonUtc + 3600000);
  assert.equal(hit.flatten, true);
  assert.equal(hit.reason, 'day-loss-stop');
  assert.equal(guardDecision(s, 99000, noonUtc + 7200000).flatten, true, 'still halted');
  assert.equal(guardDecision(s, 99000, noonUtc + 13 * 3600000).flatten, false, 'new day');
});

check('profit lock banks a good day instead of handing it back', () => {
  const s = freshState();
  guardDecision(s, 100000, noonUtc);
  assert.equal(guardDecision(s, 103200, noonUtc + 3600000).flatten, false);
  const hit = guardDecision(s, 101500, noonUtc + 7200000);
  assert.equal(hit.flatten, true);
  assert.equal(hit.reason, 'profit-lock');
});

check('ordinary wiggle triggers no guard', () => {
  const s = freshState();
  guardDecision(s, 100000, noonUtc);
  assert.equal(guardDecision(s, 100600, noonUtc + 3600000).flatten, false);
  assert.equal(guardDecision(s, 99600, noonUtc + 7200000).flatten, false);
});

check('sign flip closes first, never crosses zero in one tick', () => {
  const orders = planOrders({
    equity: 100000,
    positions: new Map([['BTC-PERP.HYPERLIQUID', { qty: 0.5, qtyText: '0.5' }]]),
    targets: new Map([['BTC-PERP.HYPERLIQUID', -0.4]]),
    prices: new Map([['BTC-PERP.HYPERLIQUID', 50000]]),
  });
  assert.ok(orders.length > 0, 'close orders planned');
  assert.ok(orders.every((o) => o.side === 'sell'), 'only closing sells');
  const sold = orders.reduce((a, o) => a + Number(o.qty), 0);
  assert.ok(Math.abs(sold - 0.5) < 1e-9, `closes exactly the held qty, sold ${sold}`);
});

console.log(`\n${passed} checks passed`);
