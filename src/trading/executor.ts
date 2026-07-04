/**
 * Live trade executor: builds transactions via PumpPortal trade-local,
 * signs locally, and submits directly to the RPC. Never throws — every
 * outcome is reported as a TradeResult.
 */

import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  VersionedTransaction,
} from '@solana/web3.js';
import { config } from '../config';
import { createLogger } from '../logger';
import type { TradeExecutor, TradeRequest, TradeResult, TokenMarketState } from '../types';

const log = createLogger('executor');

const CONFIRM_TIMEOUT_MS = 45_000;

export class LiveExecutor implements TradeExecutor {
  private readonly connection: Connection;
  private readonly keypair: Keypair;

  constructor(connection: Connection, keypair: Keypair) {
    this.connection = connection;
    this.keypair = keypair;
  }

  async execute(req: TradeRequest, state: TokenMarketState): Promise<TradeResult> {
    const label = `${req.action.toUpperCase()} ${req.mint}`;
    log.info(
      `Attempting ${label} (pool=${req.pool}, slippage=${req.slippagePct}%, ` +
        `prioFee=${req.priorityFeeSol} SOL, ` +
        `${req.action === 'buy' ? `amount=${req.amountSol} SOL` : req.sellPct !== undefined ? `sellPct=${req.sellPct}%` : `tokens=${req.amountTokens}`})`,
    );

    let lastError = 'unknown error';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const result = await this.attempt(req, state);
        if (result.ok) return result;
        lastError = result.error ?? 'unknown error';
        // Only retry (fresh POST → fresh tx) on network errors / blockhash expiry.
        if (attempt === 1 && this.isRetryable(lastError)) {
          log.warn(`${label} attempt ${attempt} failed (${lastError}) — retrying once`);
          continue;
        }
        log.bad(`${label} FAILED: ${lastError}`);
        return result;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt === 1 && this.isRetryable(lastError)) {
          log.warn(`${label} attempt ${attempt} threw (${lastError}) — retrying once`);
          continue;
        }
        log.bad(`${label} FAILED: ${lastError}`);
        return this.fail(lastError);
      }
    }
    return this.fail(lastError);
  }

  async getBalanceSol(): Promise<number> {
    const lamports = await this.connection.getBalance(this.keypair.publicKey);
    return lamports / LAMPORTS_PER_SOL;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** One full attempt: POST trade-local → sign → send → confirm. */
  private async attempt(req: TradeRequest, state: TokenMarketState): Promise<TradeResult> {
    // pump.fun tokens that migrated must not be routed to the dead curve.
    const pool = state.migrated && req.pool === 'pump' ? 'auto' : req.pool;

    const body: Record<string, unknown> = {
      publicKey: this.keypair.publicKey.toBase58(),
      action: req.action,
      mint: req.mint,
      slippage: req.slippagePct,
      priorityFee: req.priorityFeeSol,
      pool,
    };
    if (req.action === 'buy') {
      body.amount = req.amountSol;
      body.denominatedInSol = 'true';
    } else if (req.sellPct !== undefined) {
      body.amount = `${req.sellPct}%`;
      body.denominatedInSol = 'false';
    } else {
      body.amount = req.amountTokens;
      body.denominatedInSol = 'false';
    }

    const res = await fetch(config.pumpPortalTradeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (res.status !== 200) {
      const text = await res.text().catch(() => '');
      return this.fail(`PumpPortal ${res.status}: ${text || res.statusText}`);
    }

    const buf = await res.arrayBuffer();
    const tx = VersionedTransaction.deserialize(new Uint8Array(buf));
    tx.sign([this.keypair]);

    const signature = await this.connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: true,
      maxRetries: 3,
    });
    log.info(`Sent ${req.action} ${req.mint} — sig ${signature}, awaiting confirmation`);

    const confirmation = await Promise.race([
      this.connection.confirmTransaction(
        { signature, ...(await this.connection.getLatestBlockhash()) },
        'confirmed',
      ),
      new Promise<never>((_, reject) =>
        setTimeout(
          // NOT retryable: the tx may still land — a fresh POST could double-fill.
          () => reject(new Error(`confirmation unresolved after 45s (sig ${signature})`)),
          CONFIRM_TIMEOUT_MS,
        ),
      ),
    ]);

    if (confirmation.value.err) {
      return this.fail(
        `transaction failed on-chain (sig ${signature}): ${JSON.stringify(confirmation.value.err)}`,
      );
    }

    // Estimate fills from current market state; the caller reconciles the
    // real amounts from the websocket trade event.
    const price = state.priceSol;
    let solAmount = 0;
    let tokenAmount = 0;
    if (req.action === 'buy') {
      solAmount = req.amountSol ?? 0;
      tokenAmount = price > 0 ? solAmount / price : 0;
    } else {
      tokenAmount =
        req.sellPct !== undefined
          ? 0 // percentage sell: token amount unknown until reconciled
          : req.amountTokens ?? 0;
      solAmount = tokenAmount * price;
    }

    log.good(
      `CONFIRMED ${req.action} ${req.mint} — sig ${signature} ` +
        `(~${solAmount.toFixed(4)} SOL / ~${tokenAmount.toFixed(0)} tokens @ ${price} est.)`,
    );

    return {
      ok: true,
      signature,
      solAmount,
      tokenAmount,
      fillPriceSol: price,
      paper: false,
    };
  }

  private isRetryable(error: string): boolean {
    const e = error.toLowerCase();
    // A stuck confirmation may still land on-chain — never re-fire those.
    if (e.includes('confirmation unresolved')) return false;
    return (
      e.includes('blockhash') || // blockhash not found / expired
      e.includes('block height exceeded') ||
      e.includes('timeout') ||
      e.includes('timed out') ||
      e.includes('fetch failed') ||
      e.includes('network') ||
      e.includes('econnreset') ||
      e.includes('econnrefused') ||
      e.includes('etimedout') ||
      e.includes('socket') ||
      e.includes('502') ||
      e.includes('503') ||
      e.includes('504')
    );
  }

  private fail(error: string): TradeResult {
    return {
      ok: false,
      solAmount: 0,
      tokenAmount: 0,
      fillPriceSol: 0,
      error,
      paper: false,
    };
  }
}
