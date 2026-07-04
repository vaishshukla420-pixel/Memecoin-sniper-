/**
 * Opportunity scorer — blends the safety report with live momentum metrics
 * into a single 0-100 score, with a human-readable breakdown.
 */

import { config } from '../config';
import type { EntryMode, SafetyReport, TokenMarketState } from '../types';

// ---------------------------------------------------------------------------
// Rolling-window velocity metrics (shared with the strategy engine)
// ---------------------------------------------------------------------------

export interface WindowMetrics {
  /** Buy transactions per minute over the window. */
  buysPerMin: number;
  /** Buy volume in SOL over the window. */
  buyVolSol: number;
  /** Sell volume in SOL over the window. */
  sellVolSol: number;
  /** Buy/sell volume ratio (bounded; sells of 0 with buys > 0 → 99). */
  buySellRatio: number;
  /** buyVolSol - sellVolSol. */
  netFlowSol: number;
}

/** Compute velocity metrics from the rolling trade window. */
export function computeWindowMetrics(
  state: TokenMarketState,
  windowMs: number = config.entries.velocityWindowMs,
): WindowMetrics {
  const cutoff = Date.now() - windowMs;
  let buys = 0;
  let buyVolSol = 0;
  let sellVolSol = 0;
  for (const t of state.recentTrades) {
    if (t.timestamp < cutoff) continue;
    if (t.txType === 'buy') {
      buys += 1;
      buyVolSol += t.solAmount;
    } else {
      sellVolSol += t.solAmount;
    }
  }
  const minutes = Math.max(windowMs / 60_000, 1 / 60);
  const buySellRatio = sellVolSol > 0 ? buyVolSol / sellVolSol : buyVolSol > 0 ? 99 : 1;
  return {
    buysPerMin: buys / minutes,
    buyVolSol,
    sellVolSol,
    buySellRatio,
    netFlowSol: buyVolSol - sellVolSol,
  };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/**
 * Momentum score 0-100 for MOMENTUM-style entries.
 * Weights: buys/min 25, unique buyers 25, buy/sell ratio 20, curve position 20,
 * positive net flow 10.
 */
function momentumScore(state: TokenMarketState, breakdown: string[]): number {
  const e = config.entries;
  const m = computeWindowMetrics(state, e.velocityWindowMs);

  // Buys per minute — full marks at 2x the configured target.
  const bpmPts = clamp01(m.buysPerMin / (e.momentumMinBuysPerMin * 2)) * 25;
  breakdown.push(
    `buys/min ${m.buysPerMin.toFixed(1)} (target ${e.momentumMinBuysPerMin}) → ${bpmPts.toFixed(0)}/25`,
  );

  // Unique buyers — full marks at 2x the configured minimum.
  const buyers = state.uniqueBuyers.size;
  const buyerPts = clamp01(buyers / (e.momentumMinUniqueBuyers * 2)) * 25;
  breakdown.push(
    `unique buyers ${buyers} (target ${e.momentumMinUniqueBuyers}) → ${buyerPts.toFixed(0)}/25`,
  );

  // Buy/sell volume ratio — full marks at 2x the configured minimum.
  const ratioPts = clamp01(m.buySellRatio / (e.momentumMinBuySellRatio * 2)) * 20;
  breakdown.push(
    `buy/sell ratio ${m.buySellRatio.toFixed(2)} (target ${e.momentumMinBuySellRatio}) → ${ratioPts.toFixed(0)}/20`,
  );

  // Bonding-curve position — mid-window scores best, edges half, outside zero.
  const lo = e.momentumMinProgress;
  const hi = e.momentumMaxProgress;
  const p = state.bondingCurveProgress;
  const mid = (lo + hi) / 2;
  const half = (hi - lo) / 2;
  let progPts = 0;
  if (p >= lo && p <= hi && half > 0) {
    const closeness = 1 - clamp01(Math.abs(p - mid) / half); // 1 at mid, 0 at edges
    progPts = (0.5 + 0.5 * closeness) * 20; // edges 10, mid 20
  }
  breakdown.push(
    `curve progress ${(p * 100).toFixed(0)}% (window ${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}%) → ${progPts.toFixed(0)}/20`,
  );

  // Net SOL flow — reward positive pressure.
  const flowPts = m.netFlowSol > 0 ? 10 : 0;
  breakdown.push(
    `net flow ${m.netFlowSol >= 0 ? '+' : ''}${m.netFlowSol.toFixed(2)} SOL → ${flowPts}/10`,
  );

  return Math.max(0, Math.min(100, bpmPts + buyerPts + ratioPts + progPts + flowPts));
}

/**
 * Momentum score 0-100 for MIGRATION entries: recency of the migration
 * (activity freshness) 50 pts + pre-migration buyer count 50 pts.
 */
function migrationScore(state: TokenMarketState, breakdown: string[]): number {
  const e = config.entries;
  const FRESH_WINDOW_MS = 3 * 60_000;

  const sinceLastTradeMs = Math.max(0, Date.now() - state.lastTradeAt);
  const recencyPts = clamp01(1 - sinceLastTradeMs / FRESH_WINDOW_MS) * 50;
  breakdown.push(
    `migration freshness ${(sinceLastTradeMs / 1000).toFixed(0)}s since last trade (fresh < 180s) → ${recencyPts.toFixed(0)}/50`,
  );

  const buyers = state.uniqueBuyers.size;
  const buyerPts = clamp01(buyers / (e.momentumMinUniqueBuyers * 2)) * 50;
  breakdown.push(
    `pre-migration buyers ${buyers} (target ${e.momentumMinUniqueBuyers}) → ${buyerPts.toFixed(0)}/50`,
  );

  return Math.max(0, Math.min(100, recencyPts + buyerPts));
}

/**
 * Blend safety + momentum into a single 0-100 opportunity score.
 * - MOMENTUM:     55% safety / 45% momentum
 * - LAUNCH_SNIPE: 80% safety / 20% momentum (momentum barely exists → neutral 50)
 * - MIGRATION:    60% safety / 40% momentum (recency + pre-migration buyers)
 */
export function scoreOpportunity(
  state: TokenMarketState,
  safety: SafetyReport,
  mode: EntryMode,
): { score: number; breakdown: string[] } {
  const breakdown: string[] = [];
  let safetyWeight: number;
  let momentum: number;

  if (mode === 'LAUNCH_SNIPE') {
    safetyWeight = 0.8;
    momentum = 50;
    breakdown.push('momentum: neutral 50 baseline (fresh launch — no trade history yet)');
  } else if (mode === 'MIGRATION') {
    safetyWeight = 0.6;
    momentum = migrationScore(state, breakdown);
  } else {
    safetyWeight = 0.55;
    momentum = momentumScore(state, breakdown);
  }

  const momentumWeight = 1 - safetyWeight;
  const blended = safety.score * safetyWeight + momentum * momentumWeight;
  const score = Math.round(Math.max(0, Math.min(100, blended)));
  breakdown.push(
    `blend: safety ${safety.score.toFixed(0)}/100 × ${(safetyWeight * 100).toFixed(0)}% + ` +
      `momentum ${momentum.toFixed(0)}/100 × ${(momentumWeight * 100).toFixed(0)}% = ${score}`,
  );

  return { score, breakdown };
}
