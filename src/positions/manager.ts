/**
 * Position manager — owns every open position and ALL exit logic.
 *
 * Exits are where the money is made: takes profit in legs (TP1/TP2), trails
 * the runner, hard-stops losers, time-stops dead money, and slams the exit on
 * rug signals (dev sell / whale dump / liquidity drain) the instant they hit.
 *
 * Events:
 *  - 'opened' (position)
 *  - 'closed' (position, tradeRecord)   — emitted AFTER internal cleanup
 *  - 'rug'    (mint, creator)           — DEV_SELL / RUG_LIQUIDITY_DRAIN exits
 */

import { EventEmitter } from 'node:events';
import { config } from '../config';
import { createLogger } from '../logger';
import type {
  EntryDecision,
  ExitReason,
  Position,
  TokenMarketState,
  TokenTradeEvent,
  TradeExecutor,
  TradeRecord,
  TradeRequest,
} from '../types';

const DUST_TOKENS = 1e-6;
const MAX_SELL_RETRIES = 5;

interface PositionMeta {
  safetyScore: number;
  creator: string;
}

export class PositionManager extends EventEmitter {
  private readonly log = createLogger('positions');
  private readonly positions = new Map<string, Position>();
  /** Extra per-position data for the trade record / rug blacklisting. */
  private readonly meta = new Map<string, PositionMeta>();
  /** Last known market state per mint — needed to execute sells any time. */
  private readonly lastState = new Map<string, TokenMarketState>();
  /** Pending full-exit reasons (emergency or failed sells awaiting retry). */
  private readonly exiting = new Map<string, ExitReason>();
  /** Consecutive failed sell attempts per mint. */
  private readonly sellFailures = new Map<string, number>();
  /** Per-mint in-flight guard so tick + emergency exits never double-sell. */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly executor: TradeExecutor,
    private readonly opts: { paper: boolean },
  ) {
    super();
  }

  // ---------------------------------------------------------------------------
  // Read access
  // ---------------------------------------------------------------------------

  /** All open positions. */
  open(): Position[] {
    return [...this.positions.values()].filter((p) => p.status === 'open');
  }

  get(mint: string): Position | undefined {
    return this.positions.get(mint);
  }

  get count(): number {
    return this.open().length;
  }

  // ---------------------------------------------------------------------------
  // Entry
  // ---------------------------------------------------------------------------

  async openPosition(
    decision: EntryDecision,
    state: TokenMarketState,
    symbol: string,
    safetyScore: number,
  ): Promise<Position | null> {
    const mint = decision.mint;
    if (this.positions.has(mint)) return null; // never double-enter
    if (this.inFlight.has(mint)) return null;

    this.inFlight.add(mint);
    try {
      const req: TradeRequest = {
        action: 'buy',
        mint,
        amountSol: decision.sizeSol,
        slippagePct: decision.slippagePct,
        pool: state.pool,
        priorityFeeSol: config.entries.priorityFeeSol,
      };
      const result = await this.executor.execute(req, state);
      if (!result.ok || result.tokenAmount <= 0) {
        this.log.error(`buy ${symbol} (${mint.slice(0, 8)}…) failed: ${result.error ?? 'no tokens filled'}`);
        return null;
      }

      const now = Date.now();
      const position: Position = {
        mint,
        symbol,
        mode: decision.mode,
        openedAt: now,
        entryPriceSol: result.fillPriceSol,
        entrySol: decision.sizeSol,
        tokensHeld: result.tokenAmount,
        tokensInitial: result.tokenAmount,
        peakPriceSol: result.fillPriceSol,
        tp1Done: false,
        tp2Done: false,
        legs: [
          {
            action: 'buy',
            solAmount: result.solAmount,
            tokenAmount: result.tokenAmount,
            priceSol: result.fillPriceSol,
            reason: 'ENTRY',
            signature: result.signature,
            at: now,
          },
        ],
        status: 'open',
        realizedSol: 0,
      };

      this.positions.set(mint, position);
      this.meta.set(mint, { safetyScore, creator: state.creator });
      this.lastState.set(mint, state);
      this.log.good(
        `opened ${symbol} [${decision.mode}] ${decision.sizeSol.toFixed(4)} SOL → ` +
          `${result.tokenAmount.toFixed(0)} tokens @ ${result.fillPriceSol.toExponential(3)}`,
      );
      this.emit('opened', position);
      return position;
    } catch (e) {
      this.log.error(`buy ${symbol} threw: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    } finally {
      this.inFlight.delete(mint);
    }
  }

  // ---------------------------------------------------------------------------
  // Fast-path emergency detection on every trade event
  // ---------------------------------------------------------------------------

  onTrade(e: TokenTradeEvent, state: TokenMarketState): void {
    const position = this.positions.get(e.mint);
    if (!position || position.status !== 'open') return;

    this.lastState.set(e.mint, state);
    if (state.priceSol > position.peakPriceSol) position.peakPriceSol = state.priceSol;

    if (e.txType !== 'sell') return;

    // Dev sell — creator dumping on us.
    if (e.trader === state.creator) {
      const stackBeforeSell = state.creatorTokens + e.tokenAmount;
      const dumpedBig =
        stackBeforeSell > 0 &&
        e.tokenAmount > (config.exits.devSellExitPct / 100) * stackBeforeSell;
      if (state.creatorSold || dumpedBig) {
        void this.emergencyExit(e.mint, 'DEV_SELL');
        return;
      }
    }

    // Whale dump — a single sell that's a big chunk of the curve's SOL.
    if (
      state.vSolInBondingCurve > 0 &&
      e.solAmount >= (state.vSolInBondingCurve * config.exits.whaleDumpCurvePct) / 100
    ) {
      void this.emergencyExit(e.mint, 'WHALE_DUMP');
    }
  }

  /** Idempotent: queues + immediately attempts a 100% exit. */
  private async emergencyExit(mint: string, reason: ExitReason): Promise<void> {
    const position = this.positions.get(mint);
    if (!position || position.status !== 'open') return;
    if (this.exiting.has(mint)) return; // already on the way out

    this.exiting.set(mint, reason);
    this.log.bad(`EMERGENCY EXIT ${position.symbol}: ${reason} — selling 100% now`);
    await this.sellPct(position, 100, reason);
    // If the sell failed, the pending reason stays queued and tick() retries.
  }

  // ---------------------------------------------------------------------------
  // Monitor loop
  // ---------------------------------------------------------------------------

  async tick(
    getState: (mint: string) => TokenMarketState | undefined,
    curveDrawdownPct: (mint: string) => number,
  ): Promise<void> {
    const x = config.exits;

    for (const position of [...this.positions.values()]) {
      if (position.status !== 'open') continue;
      const mint = position.mint;
      if (this.inFlight.has(mint)) continue;

      // Retry any queued full exit first (emergency or previously failed sell).
      const pending = this.exiting.get(mint);
      if (pending) {
        await this.sellPct(position, 100, pending);
        continue;
      }

      const state = getState(mint) ?? this.lastState.get(mint);
      if (!state) continue;
      this.lastState.set(mint, state);

      const price = state.priceSol;
      if (!(price > 0)) continue;
      if (price > position.peakPriceSol) position.peakPriceSol = price;
      const gainPct = (price / position.entryPriceSol - 1) * 100;

      // 1. Liquidity drain — the curve is being emptied. Get out.
      if (curveDrawdownPct(mint) >= x.liquidityDrainPct) {
        await this.fullExit(position, 'RUG_LIQUIDITY_DRAIN');
        continue;
      }

      // 2. Hard stop loss.
      if (gainPct <= -x.hardStopLossPct) {
        await this.fullExit(position, 'STOP_LOSS');
        continue;
      }

      // 3. TP1 — sell tp1SellPct% of the INITIAL stack.
      if (!position.tp1Done && gainPct >= x.tp1GainPct) {
        const tokensToSell = (position.tokensInitial * x.tp1SellPct) / 100;
        const pctOfCurrent = Math.min(100, (tokensToSell / position.tokensHeld) * 100);
        if (await this.sellPct(position, pctOfCurrent, 'TP1')) position.tp1Done = true;
        continue;
      }

      // 4. TP2 — sell tp2SellPct% of what we still hold.
      if (position.tp1Done && !position.tp2Done && gainPct >= x.tp2GainPct) {
        if (await this.sellPct(position, x.tp2SellPct, 'TP2')) position.tp2Done = true;
        continue;
      }

      // 5. Trailing stop on the runner (armed after TP1).
      if (position.tp1Done && price <= position.peakPriceSol * (1 - x.trailingStopPct / 100)) {
        await this.fullExit(position, 'TRAILING_STOP');
        continue;
      }

      // 6. Time stop — dead money that never even paid TP1.
      const ageMin = (Date.now() - position.openedAt) / 60_000;
      if (ageMin >= x.timeStopMin && gainPct < x.timeStopMinGainPct && !position.tp1Done) {
        await this.fullExit(position, 'TIME_STOP');
        continue;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Shutdown
  // ---------------------------------------------------------------------------

  async closeAll(reason: ExitReason): Promise<void> {
    const open = this.open();
    if (open.length) this.log.warn(`closing ${open.length} open position(s): ${reason}`);
    for (const position of open) {
      this.exiting.set(position.mint, reason);
      await this.sellPct(position, 100, reason);
    }
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async fullExit(position: Position, reason: ExitReason): Promise<void> {
    // Queue the reason so a failed sell is retried on subsequent ticks.
    if (!this.exiting.has(position.mint)) this.exiting.set(position.mint, reason);
    await this.sellPct(position, 100, this.exiting.get(position.mint) ?? reason);
  }

  /**
   * Sell `pct`% of CURRENT holdings. Returns true on a successful fill.
   * All exits funnel through here: single concurrency guard, single retry cap.
   */
  private async sellPct(position: Position, pct: number, reason: ExitReason): Promise<boolean> {
    const mint = position.mint;
    if (position.status !== 'open') return false;
    if (this.inFlight.has(mint)) return false;

    const state = this.lastState.get(mint);
    if (!state) {
      this.log.error(`cannot sell ${position.symbol}: no market state cached`);
      return false;
    }

    const sellPct = Math.max(1, Math.min(100, pct));
    this.inFlight.add(mint);
    try {
      const req: TradeRequest = {
        action: 'sell',
        mint,
        sellPct,
        slippagePct: config.entries.slippage.exitPct,
        pool: state.pool,
        priorityFeeSol: config.entries.exitPriorityFeeSol,
      };
      const result = await this.executor.execute(req, state);

      if (!result.ok) {
        this.recordSellFailure(position, reason, result.error ?? 'unknown error');
        return false;
      }

      this.sellFailures.delete(mint);
      // Live percentage sells can't report exact fills (tokenAmount 0 until
      // reconciled on-chain) — estimate from our own book so PnL stays honest.
      const tokensSold =
        result.tokenAmount > 0 ? result.tokenAmount : (position.tokensHeld * sellPct) / 100;
      const solReceived =
        result.solAmount > 0 ? result.solAmount : tokensSold * result.fillPriceSol;
      position.tokensHeld = Math.max(0, position.tokensHeld - tokensSold);
      position.realizedSol += solReceived;
      position.legs.push({
        action: 'sell',
        solAmount: solReceived,
        tokenAmount: tokensSold,
        priceSol: result.fillPriceSol,
        reason,
        signature: result.signature,
        at: Date.now(),
      });
      this.log.info(
        `sold ${sellPct.toFixed(0)}% of ${position.symbol} [${reason}] → ` +
          `+${solReceived.toFixed(4)} SOL @ ${result.fillPriceSol.toExponential(3)}`,
      );

      if (sellPct >= 100 || position.tokensHeld <= DUST_TOKENS) {
        this.closePosition(position, reason);
      }
      return true;
    } catch (e) {
      this.recordSellFailure(position, reason, e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      this.inFlight.delete(mint);
    }
  }

  private recordSellFailure(position: Position, reason: ExitReason, error: string): void {
    const mint = position.mint;
    const failures = (this.sellFailures.get(mint) ?? 0) + 1;
    this.sellFailures.set(mint, failures);
    this.log.error(
      `sell ${position.symbol} [${reason}] FAILED (attempt ${failures}/${MAX_SELL_RETRIES}): ${error} — will retry next tick`,
    );
    if (failures >= MAX_SELL_RETRIES) {
      this.log.bad(
        `FORCE-CLOSING ${position.symbol} after ${MAX_SELL_RETRIES} failed sells — ` +
          `${position.tokensHeld.toFixed(0)} tokens STRANDED in wallet, realized ${position.realizedSol.toFixed(4)} SOL. ` +
          `Manual intervention required for mint ${mint}.`,
      );
      this.closePosition(position, reason);
    }
  }

  private closePosition(position: Position, reason: ExitReason): void {
    const mint = position.mint;
    position.status = 'closed';
    position.closedAt = Date.now();
    position.exitReason = reason;

    const meta = this.meta.get(mint);
    const creator = meta?.creator ?? this.lastState.get(mint)?.creator ?? '';
    const pnlSol = position.realizedSol - position.entrySol;
    const record: TradeRecord = {
      mint,
      symbol: position.symbol,
      mode: position.mode,
      openedAt: position.openedAt,
      closedAt: position.closedAt,
      entrySol: position.entrySol,
      exitSol: position.realizedSol,
      pnlSol,
      pnlPct: position.entrySol > 0 ? (pnlSol / position.entrySol) * 100 : 0,
      exitReason: reason,
      safetyScore: meta?.safetyScore ?? 0,
      paper: this.opts.paper,
    };

    // Internal cleanup BEFORE emitting.
    this.positions.delete(mint);
    this.meta.delete(mint);
    this.lastState.delete(mint);
    this.exiting.delete(mint);
    this.sellFailures.delete(mint);

    if (reason === 'DEV_SELL' || reason === 'RUG_LIQUIDITY_DRAIN') {
      this.emit('rug', mint, creator);
    }
    this.emit('closed', position, record);
  }
}
