/**
 * Strategy engine — decides IF and HOW to enter a token.
 *
 * Global risk gates first, then mode selection (MIGRATION > LAUNCH_SNIPE >
 * MOMENTUM, first match wins), then a blended opportunity score, then sizing.
 */

import { config } from '../config';
import { createLogger } from '../logger';
import type { EntryDecision, EntryMode, SafetyReport, TokenMarketState } from '../types';
import { computeWindowMetrics, scoreOpportunity } from './scorer';

const MIGRATION_FRESH_MS = 3 * 60_000;
const MOMENTUM_MIN_AGE_MS = 60_000;

export interface DecisionContext {
  balanceSol: number;
  openPositions: number;
  hasPosition: boolean;
  halted: boolean;
  /**
   * False when the per-token trade stream is unavailable (PumpPortal free
   * tier). Momentum entries are impossible without it; migration entries
   * fall back to recency-only gating. Defaults to true.
   */
  tradeDataAvailable?: boolean;
}

export class StrategyEngine {
  private readonly log = createLogger('strategy');
  private readonly cfg = config;

  constructor() {
    this.log.debug(
      `strategy ready — modes: launch=${this.cfg.entries.launchSnipeEnabled} ` +
        `momentum=${this.cfg.entries.momentumEnabled} migration=${this.cfg.entries.migrationEnabled}`,
    );
  }

  decide(state: TokenMarketState, safety: SafetyReport, ctx: DecisionContext): EntryDecision | null {
    // -----------------------------------------------------------------------
    // Global gates — any failure means no trade, period.
    // -----------------------------------------------------------------------
    if (ctx.halted) return null;
    if (ctx.hasPosition) return null; // never double-enter the same mint
    if (ctx.openPositions >= this.cfg.risk.maxConcurrentPositions) return null;
    if (safety.hardFail) return null;

    // -----------------------------------------------------------------------
    // Mode selection — first match wins.
    // -----------------------------------------------------------------------
    const picked = this.selectMode(state, ctx.tradeDataAvailable ?? true);
    if (!picked) return null;
    const { mode, why } = picked;

    // -----------------------------------------------------------------------
    // Blended score gate (per-mode weighting lives in the scorer).
    // -----------------------------------------------------------------------
    const { score } = scoreOpportunity(state, safety, mode);
    if (score < this.cfg.entries.minSafetyScore) {
      this.log.debug(
        `${state.mint.slice(0, 8)}… [${mode}] score ${score} < min ${this.cfg.entries.minSafetyScore}`,
      );
      return null;
    }

    // -----------------------------------------------------------------------
    // Sizing.
    // -----------------------------------------------------------------------
    const riskPct = this.riskPctFor(mode);
    let sizeSol = (ctx.balanceSol * riskPct) / 100;
    sizeSol = Math.max(this.cfg.risk.minPositionSol, Math.min(this.cfg.risk.maxPositionSol, sizeSol));
    // Never commit more than half of what's left after the fee reserve.
    const spendable = (ctx.balanceSol - this.cfg.risk.feeReserveSol) * 0.5;
    sizeSol = Math.min(sizeSol, spendable);
    if (!(sizeSol >= this.cfg.risk.minPositionSol)) {
      this.log.debug(
        `${state.mint.slice(0, 8)}… [${mode}] insufficient bankroll: size ${sizeSol.toFixed(4)} < min ${this.cfg.risk.minPositionSol}`,
      );
      return null;
    }

    return {
      enter: true,
      mode,
      mint: state.mint,
      sizeSol,
      slippagePct: this.slippageFor(mode),
      reason: why,
      score,
    };
  }

  // ---------------------------------------------------------------------------
  // Mode selection
  // ---------------------------------------------------------------------------

  private selectMode(
    state: TokenMarketState,
    tradeDataAvailable: boolean,
  ): { mode: EntryMode; why: string } | null {
    const e = this.cfg.entries;
    const now = Date.now();
    const ageMs = now - state.createdAt;
    const m = computeWindowMetrics(state, e.velocityWindowMs);

    // 1. MIGRATION — token just graduated to an AMM and buyers still lead.
    // Without per-token trade data (free tier) fall back to recency alone.
    if (e.migrationEnabled && state.migrated) {
      const fresh = now - state.lastTradeAt <= MIGRATION_FRESH_MS;
      if (fresh && (!tradeDataAvailable || m.buySellRatio >= 1)) {
        return {
          mode: 'MIGRATION',
          why:
            `fresh migration to ${state.pool}, ${state.uniqueBuyers.size} buyers, ` +
            `buy/sell ratio ${m.buySellRatio.toFixed(2)}`,
        };
      }
    }

    // 2. LAUNCH_SNIPE — brand-new token, still on the curve.
    if (e.launchSnipeEnabled && !state.migrated && ageMs <= e.launchMaxAgeMs) {
      return {
        mode: 'LAUNCH_SNIPE',
        why: `launch snipe at ${ageMs}ms old (max ${e.launchMaxAgeMs}ms), mcap ${state.marketCapSol.toFixed(1)} SOL`,
      };
    }

    // 3. MOMENTUM — established velocity in the sweet spot of the curve.
    // Requires the per-token trade stream; metrics are meaningless without it.
    if (
      tradeDataAvailable &&
      e.momentumEnabled &&
      !state.migrated &&
      state.bondingCurveProgress >= e.momentumMinProgress &&
      state.bondingCurveProgress <= e.momentumMaxProgress &&
      state.uniqueBuyers.size >= e.momentumMinUniqueBuyers &&
      m.buysPerMin >= e.momentumMinBuysPerMin &&
      m.buySellRatio >= e.momentumMinBuySellRatio &&
      ageMs >= MOMENTUM_MIN_AGE_MS && // avoid fake first-minute pumps
      !state.creatorSold
    ) {
      return {
        mode: 'MOMENTUM',
        why:
          `momentum: ${m.buysPerMin.toFixed(1)} buys/min, ${state.uniqueBuyers.size} buyers, ` +
          `ratio ${m.buySellRatio.toFixed(2)}, progress ${(state.bondingCurveProgress * 100).toFixed(0)}%`,
      };
    }

    return null;
  }

  // ---------------------------------------------------------------------------
  // Per-mode parameters
  // ---------------------------------------------------------------------------

  private riskPctFor(mode: EntryMode): number {
    switch (mode) {
      case 'LAUNCH_SNIPE':
        return this.cfg.risk.launchSnipeRiskPct;
      case 'MOMENTUM':
        return this.cfg.risk.momentumRiskPct;
      case 'MIGRATION':
        return this.cfg.risk.migrationRiskPct;
    }
  }

  private slippageFor(mode: EntryMode): number {
    switch (mode) {
      case 'LAUNCH_SNIPE':
        return this.cfg.entries.slippage.launchSnipePct;
      case 'MOMENTUM':
        return this.cfg.entries.slippage.momentumPct;
      case 'MIGRATION':
        return this.cfg.entries.slippage.migrationPct;
    }
  }
}
