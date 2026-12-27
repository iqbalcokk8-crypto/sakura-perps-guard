// Sakura Perps Guard — live paper-trading bot for predicted-perps-week-01.
// Node 22, standard library only. Runs on the entrant's own machine.
//
// Strategy in one line: volatility-normalised multi-horizon momentum on
// BTC/ETH/SOL/HYPE perpetuals, long or short, sized so the whole book stays
// near 1.5-2.0x equity, with a hard UTC-day loss stop and a profit lock,
// because MPPM(gamma=10) punishes variance and a liquidation scores -100.
//
// Prices come from Hyperliquid's public info endpoint (allMids +
// candleSnapshot, no key). predicted.gg itself serves no market prices.
// Orders go to predicted.gg paper markets only; there is no real-money path
// in this file and no wallet signature anywhere.
//
// Required environment (never commit a key):
//   CT_API_KEY    predicted.gg API key for the bound agent
//   RACE_COMMIT8  first 8 hex chars of the submitted commit SHA
// Optional:
//   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
//   BOT_STATE_FILE                   persistent state path (seq + day guards)
//   POLL_SEC                         seconds between ticks (default 600)
//   ONCE=1                           one tick, then exit (cron-friendly)
//   DRY_RUN=1                        read everything, print planned orders,
//                                    post nothing

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const COINS = [
  { coin: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID', capFrac: 0.7, qtyIncrement: 0.00001 },
  { coin: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID', capFrac: 0.6, qtyIncrement: 0.0001 },
  { coin: 'SOL', symbol: 'SOL-PERP.HYPERLIQUID', capFrac: 0.5, qtyIncrement: 0.01 },
  { coin: 'HYPE', symbol: 'HYPE-PERP.HYPERLIQUID', capFrac: 0.4, qtyIncrement: 0.01 },
];

// 15-minute bars: 1h, 4h, 12h, 24h lookbacks with their weights.
export const HORIZONS = [
  { bars: 4, weight: 0.2 },
  { bars: 16, weight: 0.3 },
  { bars: 48, weight: 0.3 },
  { bars: 96, weight: 0.2 },
];

export const RISK = {
  deadband: 0.18, // |score| below this means flat for that coin
  maxGrossFrac: 2.0, // hard cap on sum of |target| as a fraction of equity
  maxOrderFrac: 0.22, // one order never exceeds 22% of equity (venue cap 25%)
  rebalanceBandFrac: 0.035, // ignore target drift smaller than 3.5% of equity
  dayStopRet: -0.0175, // flatten and halt for the UTC day at -1.75%
  minOrderUsd: 60,
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function stdev(xs) {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(variance);
}

function ema(closes, span) {
  const k = 2 / (span + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
  return value;
}

/**
 * Momentum score in [-1, 1] from 15m closes (oldest first, at least 97).
 * Each horizon's log return is divided by the volatility expected over that
 * horizon, so a quiet drift and a violent spike are not read the same way.
 * A slow EMA gap adds a small trend-confirmation term.
 */
export function momentumScore(closes) {
  if (!Array.isArray(closes) || closes.length < 97) return null;
  if (closes.some((c) => !Number.isFinite(c) || c <= 0)) return null;
  const returns = [];
  for (let i = closes.length - 96; i < closes.length; i += 1) {
    returns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const vol15 = Math.max(stdev(returns), 0.0008);
  const last = closes[closes.length - 1];
  let score = 0;
  for (const { bars, weight } of HORIZONS) {
    const past = closes[closes.length - 1 - bars];
    const z = Math.log(last / past) / (vol15 * Math.sqrt(bars));
    score += weight * Math.tanh(z / 1.5);
  }
  const trendGap = Math.log(ema(closes, 24) / ema(closes, 96));
  score += 0.15 * Math.tanh(trendGap / (vol15 * Math.sqrt(48)));
  return { score: clamp(score / 1.15, -1, 1), vol15, dailyVol: vol15 * Math.sqrt(96) };
}

/** Gross exposure shrinks when BTC realised volatility is already high. */
export function volScale(btcDailyVol) {
  if (!Number.isFinite(btcDailyVol) || btcDailyVol <= 0) return 0.8;
  if (btcDailyVol > 0.045) return 0.62;
  if (btcDailyVol > 0.035) return 0.8;
  if (btcDailyVol < 0.018) return 1.08;
  return 1;
}

/**
 * Target book as signed fractions of equity, keyed by symbol.
 * `signals` maps symbol -> { score, dailyVol } (BTC dailyVol drives sizing).
 * Weak signals stay flat; allocation follows conviction times the coin cap,
 * then the whole book is scaled under the gross cap.
 */
export function computeTargets(signals) {
  const active = COINS.filter((c) => {
    const s = signals.get(c.symbol);
    return s && Math.abs(s.score) >= RISK.deadband;
  });
  const targets = new Map(COINS.map((c) => [c.symbol, 0]));
  if (active.length === 0) return targets;
  const meanConviction =
    active.reduce((a, c) => a + Math.abs(signals.get(c.symbol).score), 0) / active.length;
  const btc = signals.get('BTC-PERP.HYPERLIQUID');
  let gross = clamp(0.95 + 1.35 * meanConviction, 0.9, RISK.maxGrossFrac);
  gross *= volScale(btc ? btc.dailyVol : NaN);
  gross = Math.min(gross, RISK.maxGrossFrac);
  const weights = active.map((c) => Math.abs(signals.get(c.symbol).score) * c.capFrac);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  active.forEach((c, i) => {
    const raw = (gross * weights[i]) / weightSum;
    const capped = Math.min(raw, c.capFrac);
    targets.set(c.symbol, Math.sign(signals.get(c.symbol).score) * capped);
  });
  return targets;
}

function floorToIncrement(qty, increment) {
  const units = Math.floor(qty / increment + 1e-9);
  if (units <= 0) return '0';
  const decimals = Math.max(0, Math.ceil(-Math.log10(increment)));
  return (units * increment).toFixed(decimals);
}

/**
 * Turn targets into market orders. Every order is at most 22% of equity, so
 * a large flip is chunked; a full close sends the exact held quantity on its
 * final chunk. Symbols without a fresh price are left untouched, never
 * force-closed on stale data.
 */
export function planOrders({ equity, positions, targets, prices, flatten = false }) {
  const orders = [];
  for (const c of COINS) {
    const price = prices.get(c.symbol);
    if (!Number.isFinite(price) || price <= 0) continue;
    const pos = positions.get(c.symbol) ?? { qty: 0, qtyText: '0' };
    let targetFrac = flatten ? 0 : (targets.get(c.symbol) ?? 0);
    const currentUsd = pos.qty * price;
    // A sign flip closes first and opens on a later tick: venues may refuse
    // one market order that crosses through zero, and a refused flip would
    // leave the old position running against the new signal.
    if (currentUsd !== 0 && targetFrac !== 0 && Math.sign(targetFrac) !== Math.sign(currentUsd)) {
      targetFrac = 0;
    }
    const deltaUsd = targetFrac * equity - currentUsd;
    const closing = targetFrac === 0 && Math.abs(currentUsd) > RISK.minOrderUsd;
    if (!closing && Math.abs(deltaUsd) < RISK.rebalanceBandFrac * equity) continue;
    let remaining = deltaUsd;
    let plannedQty = 0;
    for (let guard = 0; guard < 14; guard += 1) {
      if (Math.abs(remaining) < Math.max(RISK.minOrderUsd, equity * 0.004)) break;
      const chunk = clamp(remaining, -RISK.maxOrderFrac * equity, RISK.maxOrderFrac * equity);
      const isFinalClose =
        targetFrac === 0 && Math.abs(chunk - remaining) < 1 && pos.qty !== 0;
      // The final close chunk sends only what earlier chunks have not
      // already planned to sell, never the full held quantity twice.
      const qtyText = isFinalClose
        ? String(Math.abs(Number(pos.qtyText)) - plannedQty)
        : floorToIncrement(Math.abs(chunk) / price, c.qtyIncrement);
      const qty = Number(qtyText);
      if (!(qty > 0)) break;
      orders.push({
        symbol: c.symbol,
        side: chunk > 0 ? 'buy' : 'sell',
        qty: qtyText,
        estNotionalUsd: Math.round(qty * price * 100) / 100,
      });
      remaining -= Math.sign(chunk) * qty * price;
      plannedQty += qty;
      if (isFinalClose) break;
    }
  }
  return orders;
}

export function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function nextUtcMidnightMs(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/**
 * UTC-day guards. State is mutated and returned with the decision.
 * - Loss stop: day return at or below -1.75% flattens and halts the day.
 * - Profit lock: once the day has peaked at +2%/+3%/+5%, giving back to
 *   +0.8%/+1.6%/+3% flattens and halts, so a good day is banked instead of
 *   being handed back to variance the score already penalises.
 * A halt is a cooldown until the next UTC day; there is no martingale path
 * and no re-entry on the same day after a stop.
 */
export function guardDecision(state, equity, nowMs) {
  const day = utcDayKey(nowMs);
  if (state.utcDay !== day || !(state.dayStartEquity > 0)) {
    state.utcDay = day;
    state.dayStartEquity = equity;
    state.peakEquity = equity;
    state.haltedUntilMs = 0;
    state.haltReason = '';
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const dayRet = equity / state.dayStartEquity - 1;
  const peakRet = state.peakEquity / state.dayStartEquity - 1;
  if (state.haltedUntilMs > nowMs) {
    return { flatten: true, reason: state.haltReason || 'halted', dayRet, peakRet };
  }
  const lockFloor = peakRet >= 0.05 ? 0.03 : peakRet >= 0.03 ? 0.016 : peakRet >= 0.02 ? 0.008 : null;
  let reason = '';
  if (dayRet <= RISK.dayStopRet) reason = 'day-loss-stop';
  else if (lockFloor !== null && dayRet <= lockFloor) reason = 'profit-lock';
  if (reason) {
    state.haltedUntilMs = nextUtcMidnightMs(nowMs);
    state.haltReason = reason;
    return { flatten: true, reason, dayRet, peakRet };
  }
  return { flatten: false, reason: '', dayRet, peakRet };
}

// ---- live wiring (not exercised by the offline tests) ----

function log(event) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
}

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function predicted(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${apiKey}` },
  });
}

async function hyperliquid(body) {
  return fetchJson('https://api.hyperliquid.xyz/info', { method: 'POST', body: JSON.stringify(body) });
}

async function marketSnapshot(nowMs) {
  const mids = await hyperliquid({ type: 'allMids' });
  const prices = new Map();
  const signals = new Map();
  for (const c of COINS) {
    const mid = Number(mids[c.coin]);
    if (Number.isFinite(mid) && mid > 0) prices.set(c.symbol, mid);
    const candles = await hyperliquid({
      type: 'candleSnapshot',
      req: { coin: c.coin, interval: '15m', startTime: nowMs - 30 * 3600 * 1000, endTime: nowMs },
    });
    if (!Array.isArray(candles) || candles.length < 97) continue;
    const lastCandle = candles[candles.length - 1];
    if (nowMs - Number(lastCandle.t) > 45 * 60 * 1000) continue; // stale: skip coin
    const closes = candles.map((k) => Number(k.c));
    const signal = momentumScore(closes);
    if (signal) signals.set(c.symbol, signal);
    if (!prices.has(c.symbol) && closes.length > 0) prices.set(c.symbol, closes[closes.length - 1]);
  }
  return { prices, signals };
}

function loadState(path) {
  const fresh = {
    seq: Math.floor(Date.now() / 1000),
    acceptedOrders: 0,
    utcDay: '',
    dayStartEquity: 0,
    peakEquity: 0,
    haltedUntilMs: 0,
    haltReason: '',
    lastTickAt: '',
  };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

async function tick(cfg, state) {
  const nowMs = Date.now();
  const [account, posList, market] = await Promise.all([
    predicted(cfg.baseUrl, cfg.apiKey, '/v1/account'),
    predicted(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
    marketSnapshot(nowMs),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
    ]),
  );
  const guard = guardDecision(state, equity, nowMs);
  const targets = computeTargets(market.signals);
  // A coin with no fresh signal keeps its current book: drop it from targets
  // by pinning the target to the current fraction instead of forcing flat.
  for (const c of COINS) {
    if (!market.signals.has(c.symbol) && !guard.flatten) {
      const price = market.prices.get(c.symbol);
      const pos = positions.get(c.symbol);
      if (price && pos) targets.set(c.symbol, (pos.qty * price) / equity);
    }
  }
  const planned = planOrders({
    equity,
    positions,
    targets,
    prices: market.prices,
    flatten: guard.flatten,
  });
  state.lastTickAt = new Date(nowMs).toISOString();
  log({
    event: 'tick',
    equity,
    dayRet: Number(guard.dayRet.toFixed(5)),
    peakRet: Number(guard.peakRet.toFixed(5)),
    guard: guard.reason || 'none',
    signals: Object.fromEntries(
      [...market.signals].map(([s, v]) => [s, Number(v.score.toFixed(3))]),
    ),
    targets: Object.fromEntries([...targets].map(([s, v]) => [s, Number(v.toFixed(3))])),
    planned: planned.length,
    dryRun: cfg.dryRun,
  });
  for (const order of planned) {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    // Persist the spent sequence number before posting, so a crash can never
    // make a later run reuse a client_order_id the venue already saw.
    saveState(cfg.statePath, state);
    if (cfg.dryRun) {
      log({ event: 'dry-run-order', clientOrderId, ...order });
      continue;
    }
    try {
      const accepted = await predicted(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: clientOrderId,
          symbol: order.symbol,
          asset_class: 'crypto',
          side: order.side,
          type: 'market',
          qty: order.qty,
          time_in_force: 'gtc',
        }),
      });
      state.acceptedOrders += 1;
      saveState(cfg.statePath, state);
      log({
        event: 'order-accepted',
        clientOrderId,
        ...order,
        status: accepted.order?.status ?? 'accepted',
      });
    } catch (err) {
      // A refused order is not a fill; the next tick re-plans from the real
      // book, which is also how a flip that cannot cross in one order heals.
      log({ event: 'order-refused', clientOrderId, ...order, error: err.message });
    }
  }
  saveState(cfg.statePath, state);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim() ?? '';
  if (!apiKey) throw new Error('CT_API_KEY is required');
  const commit8 = (process.env.RACE_COMMIT8?.trim() ?? (dryRun ? '00000000' : '')).toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    dryRun,
    statePath: resolve(process.env.BOT_STATE_FILE?.trim() || '.sakura-perps-state.json'),
    pollSec: Math.max(60, Number(process.env.POLL_SEC) || 600),
  };
  const state = loadState(cfg.statePath);
  log({ event: 'start', commit8, dryRun, pollSec: cfg.pollSec, seq: state.seq });
  for (;;) {
    try {
      await tick(cfg, state);
    } catch (err) {
      log({ event: 'tick-error', error: err.message });
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
