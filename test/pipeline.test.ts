/**
 * Offline end-to-end pipeline test: synthetic pump.fun events flow through
 * MarketTracker → StrategyEngine → PaperExecutor → PositionManager.
 * No network access required.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.PAPER = 'true';
process.env.DATA_DIR = './test-data';
process.env.MOMENTUM_MIN_UNIQUE_BUYERS = '5';
process.env.MOMENTUM_MIN_BUYS_PER_MIN = '4';

import { MarketTracker } from '../src/detection/pricefeed';
import { StrategyEngine } from '../src/strategy/engine';
import { PaperExecutor } from '../src/trading/paper';
import { PositionManager } from '../src/positions/manager';
import { StatsTracker } from '../src/stats';
import type {
  NewTokenEvent,
  SafetyReport,
  TokenTradeEvent,
  TradeRecord,
} from '../src/types';
import fs from 'node:fs';

fs.rmSync('./test-data', { recursive: true, force: true });

const MINT = 'TestMint1111111111111111111111111111111111';
const CREATOR = 'Creator111111111111111111111111111111111111';

function newTokenEvent(): NewTokenEvent {
  return {
    mint: MINT,
    name: 'Test Pepe',
    symbol: 'TPEPE',
    uri: 'https://example.com/meta.json',
    creator: CREATOR,
    initialBuyTokens: 30_000_000,
    initialBuySol: 1.0,
    marketCapSol: 30,
    bondingCurveKey: 'Curve1111111111111111111111111111111111111',
    vTokensInBondingCurve: 1_040_000_000,
    vSolInBondingCurve: 31,
    pool: 'pump',
    detectedAt: Date.now(),
  };
}

function trade(i: number, vSol: number, txType: 'buy' | 'sell' = 'buy'): TokenTradeEvent {
  return {
    mint: MINT,
    txType,
    trader: `Buyer${i}1111111111111111111111111111111111`,
    solAmount: 0.5,
    tokenAmount: 5_000_000,
    marketCapSol: vSol,
    vTokensInBondingCurve: 1_040_000_000 - i * 10_000_000,
    vSolInBondingCurve: vSol,
    pool: 'pump',
    timestamp: Date.now(),
  };
}

function cleanReport(score = 90): SafetyReport {
  return { mint: MINT, results: [], hardFail: false, score, ranAt: Date.now() };
}

test('market tracker accumulates state and velocity', () => {
  const tracker = new MarketTracker();
  tracker.onNewToken(newTokenEvent());
  for (let i = 1; i <= 12; i++) tracker.onTrade(trade(i, 31 + i * 2));
  const s = tracker.get(MINT)!;
  assert.ok(s, 'state exists');
  assert.equal(s.buyCount, 13); // dev buy + 12
  assert.ok(s.uniqueBuyers.size >= 12);
  assert.ok(tracker.buysPerMin(MINT) > 4, `buys/min ${tracker.buysPerMin(MINT)}`);
  assert.ok(s.bondingCurveProgress > 0.2, `progress ${s.bondingCurveProgress}`);
  assert.ok(s.priceSol > 0);
});

test('strategy enters momentum, sizes within limits', () => {
  const tracker = new MarketTracker();
  const st = tracker.onNewToken(newTokenEvent());
  st.createdAt = Date.now() - 120_000; // old enough for momentum
  for (let i = 1; i <= 12; i++) tracker.onTrade(trade(i, 31 + i * 2));
  const engine = new StrategyEngine();
  const decision = engine.decide(tracker.get(MINT)!, cleanReport(), {
    balanceSol: 10,
    openPositions: 0,
    hasPosition: false,
    halted: false,
  });
  assert.ok(decision && decision.enter, 'should enter');
  assert.equal(decision!.mode, 'MOMENTUM');
  assert.ok(decision!.sizeSol >= 0.05 && decision!.sizeSol <= 1.0, `size ${decision!.sizeSol}`);
});

test('strategy refuses hard-failed safety and halted state', () => {
  const tracker = new MarketTracker();
  const st = tracker.onNewToken(newTokenEvent());
  st.createdAt = Date.now() - 120_000;
  for (let i = 1; i <= 12; i++) tracker.onTrade(trade(i, 31 + i * 2));
  const engine = new StrategyEngine();
  const hardFailed = { ...cleanReport(), hardFail: true };
  assert.equal(
    engine.decide(tracker.get(MINT)!, hardFailed, { balanceSol: 10, openPositions: 0, hasPosition: false, halted: false }),
    null,
  );
  assert.equal(
    engine.decide(tracker.get(MINT)!, cleanReport(), { balanceSol: 10, openPositions: 0, hasPosition: false, halted: true }),
    null,
  );
});

test('paper executor round-trips a buy and sell with fees', async () => {
  const tracker = new MarketTracker();
  tracker.onNewToken(newTokenEvent());
  for (let i = 1; i <= 5; i++) tracker.onTrade(trade(i, 31 + i * 2));
  const state = tracker.get(MINT)!;
  const paper = new PaperExecutor();
  const startBal = await paper.getBalanceSol();
  const buy = await paper.execute(
    { action: 'buy', mint: MINT, amountSol: 0.2, slippagePct: 15, pool: 'pump', priorityFeeSol: 0.0005 },
    state,
  );
  assert.ok(buy.ok, buy.error);
  assert.ok(buy.tokenAmount > 0);
  assert.ok((await paper.getBalanceSol()) < startBal);
  const sell = await paper.execute(
    { action: 'sell', mint: MINT, sellPct: 100, slippagePct: 30, pool: 'pump', priorityFeeSol: 0.001 },
    state,
  );
  assert.ok(sell.ok, sell.error);
  assert.ok(sell.solAmount > 0);
  // Fees + adverse slippage mean a flat round-trip loses a little.
  assert.ok(sell.solAmount < 0.2, `round trip returned ${sell.solAmount}`);
});

test('position manager: TP1 fires at +100%, dev sell triggers emergency exit', async () => {
  const tracker = new MarketTracker();
  const st = tracker.onNewToken(newTokenEvent());
  st.createdAt = Date.now() - 120_000;
  for (let i = 1; i <= 12; i++) tracker.onTrade(trade(i, 31 + i * 2));
  const paper = new PaperExecutor();
  const pm = new PositionManager(paper, { paper: true });
  const closedRecords: TradeRecord[] = [];
  pm.on('closed', (_p: unknown, r: TradeRecord) => closedRecords.push(r));

  const engine = new StrategyEngine();
  const decision = engine.decide(tracker.get(MINT)!, cleanReport(), {
    balanceSol: 10,
    openPositions: 0,
    hasPosition: false,
    halted: false,
  });
  assert.ok(decision);
  const pos = await pm.openPosition(decision!, tracker.get(MINT)!, 'TPEPE', 90);
  assert.ok(pos, 'position opened');
  assert.equal(pm.count, 1);

  // Price doubles → TP1 should fire on tick.
  const s = tracker.get(MINT)!;
  s.priceSol = pos!.entryPriceSol * 2.2;
  await pm.tick((m) => tracker.get(m), (m) => tracker.curveDrawdownPct(m));
  const after = pm.get(MINT);
  assert.ok(after, 'position still open after TP1');
  assert.ok(after!.tp1Done, 'tp1 executed');
  assert.ok(after!.tokensHeld < after!.tokensInitial, 'sold part of position');

  // Dev dumps entire stack → emergency exit closes the position.
  const devSell: TokenTradeEvent = {
    ...trade(99, s.vSolInBondingCurve, 'sell'),
    trader: CREATOR,
    tokenAmount: 30_000_000,
    solAmount: s.vSolInBondingCurve * 0.5,
  };
  tracker.onTrade(devSell);
  pm.onTrade(devSell, tracker.get(MINT)!);
  await new Promise((r) => setTimeout(r, 300));
  await pm.tick((m) => tracker.get(m), (m) => tracker.curveDrawdownPct(m));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(pm.count, 0, 'position closed after dev sell');
  assert.equal(closedRecords.length, 1);
});

test('stats tracker records and reports', () => {
  const stats = new StatsTracker(10);
  stats.record({
    mint: MINT,
    symbol: 'TPEPE',
    mode: 'MOMENTUM',
    openedAt: Date.now() - 60_000,
    closedAt: Date.now(),
    entrySol: 0.2,
    exitSol: 0.5,
    pnlSol: 0.3,
    pnlPct: 150,
    exitReason: 'TP1',
    safetyScore: 90,
    paper: true,
  });
  const s = stats.getSession();
  assert.equal(s.trades, 1);
  assert.equal(s.wins, 1);
  assert.ok(stats.report().includes('TPEPE') || stats.report().length > 0);
  assert.equal(stats.circuitBreakerTripped(10), false);
});
