/**
 * Paper trading executor: simulates fills against LIVE bonding-curve state
 * (constant-product virtual reserves + pump.fun fee + random adverse slippage)
 * so paper results stay honest about what a live fill would have looked like.
 * State persists across restarts in `${dataDir}/paper-wallet.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { createLogger } from '../logger';
import type { TradeExecutor, TradeRequest, TradeResult, TokenMarketState } from '../types';

const log = createLogger('paper');

/** pump.fun trading fee (1%). */
const FEE = 0.01;

interface PersistedState {
  balanceSol: number;
  holdings: Record<string, number>;
  fillCounter: number;
}

export class PaperExecutor implements TradeExecutor {
  private balanceSol: number;
  private holdings = new Map<string, number>();
  private fillCounter = 0;
  private readonly statePath: string;

  constructor() {
    this.statePath = path.join(config.dataDir, 'paper-wallet.json');
    this.balanceSol = config.paperStartBalanceSol;
    this.load();
    log.info(
      `Paper wallet ready: ${this.balanceSol.toFixed(4)} SOL, ` +
        `${this.holdings.size} holding(s) (state: ${this.statePath})`,
    );
  }

  async execute(req: TradeRequest, state: TokenMarketState): Promise<TradeResult> {
    if (req.action === 'buy') return this.executeBuy(req, state);
    return this.executeSell(req, state);
  }

  async getBalanceSol(): Promise<number> {
    return this.balanceSol;
  }

  /** Current simulated token holdings for a mint. */
  holdingsOf(mint: string): number {
    return this.holdings.get(mint) ?? 0;
  }

  // -------------------------------------------------------------------------
  // Buys
  // -------------------------------------------------------------------------

  private executeBuy(req: TradeRequest, state: TokenMarketState): TradeResult {
    const amountSol = req.amountSol ?? 0;
    if (amountSol <= 0) {
      return this.fail(`buy ${req.mint}: amountSol missing or <= 0`);
    }
    const totalCost = amountSol + req.priorityFeeSol;
    if (this.balanceSol < totalCost) {
      return this.fail(
        `buy ${req.mint}: insufficient paper balance ` +
          `(${this.balanceSol.toFixed(4)} SOL < ${totalCost.toFixed(4)} SOL needed)`,
      );
    }

    let tokensOut: number;
    if (state.migrated || state.vSolInBondingCurve <= 0 || state.vTokensInBondingCurve <= 0) {
      // AMM / stale reserves: fill at last price with the same fee.
      if (state.priceSol <= 0) return this.fail(`buy ${req.mint}: no price available`);
      tokensOut = (amountSol * (1 - FEE)) / state.priceSol;
    } else {
      // Constant-product bonding curve: k = vSol * vTokens.
      const vSol = state.vSolInBondingCurve;
      const vTokens = state.vTokensInBondingCurve;
      const k = vSol * vTokens;
      const solInAfterFee = amountSol * (1 - FEE);
      tokensOut = vTokens - k / (vSol + solInAfterFee);
    }

    // Adverse slippage: competing snipers land first, moving price against us
    // by a random 0–40% of the slippage budget we were willing to accept.
    const penaltyPct = this.adversePenaltyPct(req.slippagePct);
    tokensOut = tokensOut / (1 + penaltyPct / 100);

    if (!(tokensOut > 0)) return this.fail(`buy ${req.mint}: computed zero fill`);

    const fillPriceSol = amountSol / tokensOut;
    this.balanceSol -= totalCost;
    this.holdings.set(req.mint, this.holdingsOf(req.mint) + tokensOut);
    this.persist();

    const signature = this.fakeSignature();
    log.good(
      `PAPER BUY ${req.mint}: ${amountSol.toFixed(4)} SOL → ${tokensOut.toFixed(0)} tokens ` +
        `@ ${fillPriceSol.toExponential(4)} SOL (adverse ${penaltyPct.toFixed(2)}%, ` +
        `balance ${this.balanceSol.toFixed(4)} SOL) sig=${signature}`,
    );

    return {
      ok: true,
      signature,
      solAmount: amountSol,
      tokenAmount: tokensOut,
      fillPriceSol,
      paper: true,
    };
  }

  // -------------------------------------------------------------------------
  // Sells
  // -------------------------------------------------------------------------

  private executeSell(req: TradeRequest, state: TokenMarketState): TradeResult {
    const held = this.holdingsOf(req.mint);
    if (held <= 0) {
      return this.fail(`sell ${req.mint}: no paper holdings`);
    }

    let tokens =
      req.sellPct !== undefined ? (held * req.sellPct) / 100 : req.amountTokens ?? 0;
    tokens = Math.min(tokens, held);
    if (tokens <= 0) {
      return this.fail(`sell ${req.mint}: token amount missing or <= 0`);
    }

    let solOut: number;
    if (state.migrated || state.vSolInBondingCurve <= 0 || state.vTokensInBondingCurve <= 0) {
      if (state.priceSol <= 0) return this.fail(`sell ${req.mint}: no price available`);
      solOut = tokens * state.priceSol * (1 - FEE);
    } else {
      // Inverse constant-product: solOut = vSol - k / (vTokens + tokensIn).
      const vSol = state.vSolInBondingCurve;
      const vTokens = state.vTokensInBondingCurve;
      const k = vSol * vTokens;
      solOut = (vSol - k / (vTokens + tokens)) * (1 - FEE);
    }

    // Same adverse penalty model as buys: price moves against us before we land.
    const penaltyPct = this.adversePenaltyPct(req.slippagePct);
    solOut = solOut / (1 + penaltyPct / 100);

    const solNet = solOut - req.priorityFeeSol;
    if (!(solOut > 0)) return this.fail(`sell ${req.mint}: computed zero fill`);

    const fillPriceSol = solOut / tokens;
    this.balanceSol += solNet;
    const remaining = held - tokens;
    if (remaining > 1e-9) this.holdings.set(req.mint, remaining);
    else this.holdings.delete(req.mint);
    this.persist();

    const signature = this.fakeSignature();
    log.good(
      `PAPER SELL ${req.mint}: ${tokens.toFixed(0)} tokens → ${solNet.toFixed(4)} SOL net ` +
        `@ ${fillPriceSol.toExponential(4)} SOL (adverse ${penaltyPct.toFixed(2)}%, ` +
        `remaining ${remaining > 1e-9 ? remaining.toFixed(0) : 0} tokens, ` +
        `balance ${this.balanceSol.toFixed(4)} SOL) sig=${signature}`,
    );

    return {
      ok: true,
      signature,
      solAmount: solNet,
      tokenAmount: tokens,
      fillPriceSol,
      paper: true,
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Random adverse price movement: 0–40% of the slippage budget. */
  private adversePenaltyPct(slippagePct: number): number {
    return Math.random() * 0.4 * slippagePct;
  }

  private fakeSignature(): string {
    this.fillCounter += 1;
    return `paper-${Date.now()}-${this.fillCounter}`;
  }

  private fail(error: string): TradeResult {
    log.warn(`PAPER reject: ${error}`);
    return {
      ok: false,
      solAmount: 0,
      tokenAmount: 0,
      fillPriceSol: 0,
      error,
      paper: true,
    };
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as PersistedState;
      if (typeof raw.balanceSol === 'number') this.balanceSol = raw.balanceSol;
      if (raw.holdings && typeof raw.holdings === 'object') {
        this.holdings = new Map(
          Object.entries(raw.holdings).filter(([, v]) => typeof v === 'number' && v > 0),
        );
      }
      if (typeof raw.fillCounter === 'number') this.fillCounter = raw.fillCounter;
    } catch (err) {
      log.warn(
        `Could not load paper state from ${this.statePath}: ` +
          `${err instanceof Error ? err.message : String(err)} — starting fresh`,
      );
    }
  }

  /** Persist wallet state after every fill; never allowed to crash the bot. */
  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const data: PersistedState = {
        balanceSol: this.balanceSol,
        holdings: Object.fromEntries(this.holdings),
        fillCounter: this.fillCounter,
      };
      fs.writeFileSync(this.statePath, JSON.stringify(data, null, 2));
    } catch (err) {
      log.warn(
        `Failed to persist paper state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
