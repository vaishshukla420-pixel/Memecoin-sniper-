/**
 * MarketTracker — live per-token market state built from PumpPortal events.
 *
 * Tracks price (from bonding-curve reserves), velocity metrics over a rolling
 * window, creator behaviour (dev sells), curve drawdown from peak, and handles
 * eviction of stale tokens under a subscription/memory budget.
 */

import { config } from '../config';
import { createLogger } from '../logger';
import { MigrationEvent, NewTokenEvent, TokenMarketState, TokenTradeEvent } from '../types';

const log = createLogger('pricefeed');

/** pump.fun bonding curve starts with 30 virtual SOL... */
const CURVE_START_VSOL = 30;
/** ...and graduates once ~85 real SOL have been added. */
const CURVE_GRADUATION_SOL = 85;

/** Timeout for DexScreener price lookups. */
const DEXSCREENER_TIMEOUT_MS = 5_000;

interface DexScreenerPair {
  priceNative?: string;
  liquidity?: { usd?: number };
}

interface DexScreenerTokenResponse {
  pairs?: DexScreenerPair[] | null;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function curveProgress(vSol: number, migrated: boolean): number {
  if (migrated) return 1;
  return clamp((vSol - CURVE_START_VSOL) / CURVE_GRADUATION_SOL, 0, 1);
}

function priceFromReserves(vSol: number, vTokens: number): number {
  return vTokens > 0 ? vSol / vTokens : 0;
}

export class MarketTracker {
  private readonly states = new Map<string, TokenMarketState>();
  /** Highest vSolInBondingCurve seen per mint (not part of TokenMarketState). */
  private readonly peakVSol = new Map<string, number>();
  /** Mints that must never be evicted (open positions). */
  private readonly protectedMints = new Set<string>();

  // -------------------------------------------------------------------------
  // Event ingestion
  // -------------------------------------------------------------------------

  /** Register a newly created token and return its initial state. */
  onNewToken(e: NewTokenEvent): TokenMarketState {
    const state: TokenMarketState = {
      mint: e.mint,
      creator: e.creator,
      createdAt: e.detectedAt,
      priceSol: priceFromReserves(e.vSolInBondingCurve, e.vTokensInBondingCurve),
      marketCapSol: e.marketCapSol,
      bondingCurveProgress: curveProgress(e.vSolInBondingCurve, false),
      vSolInBondingCurve: e.vSolInBondingCurve,
      vTokensInBondingCurve: e.vTokensInBondingCurve,
      buyCount: 1, // the dev's initial buy
      sellCount: 0,
      buyVolumeSol: e.initialBuySol,
      sellVolumeSol: 0,
      uniqueBuyers: new Set<string>([e.creator]),
      recentTrades: [],
      creatorTokens: e.initialBuyTokens,
      creatorSold: false,
      migrated: false,
      pool: e.pool,
      lastTradeAt: e.detectedAt,
    };
    this.states.set(e.mint, state);
    this.peakVSol.set(e.mint, e.vSolInBondingCurve);
    return state;
  }

  /** Apply a trade to a tracked token. Returns undefined for unknown mints. */
  onTrade(e: TokenTradeEvent): TokenMarketState | undefined {
    const s = this.states.get(e.mint);
    if (!s) return undefined;

    // Price & reserves. After migration reserves stop updating meaningfully,
    // but PumpPortal pump-amm trades still carry pool reserve figures.
    if (e.vTokensInBondingCurve > 0) {
      s.priceSol = priceFromReserves(e.vSolInBondingCurve, e.vTokensInBondingCurve);
    }
    s.vSolInBondingCurve = e.vSolInBondingCurve;
    s.vTokensInBondingCurve = e.vTokensInBondingCurve;
    s.marketCapSol = e.marketCapSol;
    s.bondingCurveProgress = curveProgress(e.vSolInBondingCurve, s.migrated);
    s.lastTradeAt = e.timestamp;

    // Peak curve SOL for drawdown detection.
    const peak = this.peakVSol.get(e.mint) ?? 0;
    if (e.vSolInBondingCurve > peak) this.peakVSol.set(e.mint, e.vSolInBondingCurve);

    // Counts & volumes.
    if (e.txType === 'buy') {
      s.buyCount += 1;
      s.buyVolumeSol += e.solAmount;
      s.uniqueBuyers.add(e.trader);
    } else {
      s.sellCount += 1;
      s.sellVolumeSol += e.solAmount;
    }

    // Creator behaviour.
    if (e.trader === s.creator) {
      if (e.txType === 'sell') {
        const before = s.creatorTokens;
        s.creatorTokens = Math.max(0, s.creatorTokens - e.tokenAmount);
        // "Meaningful" = more than 1% of the stack they held before this sell.
        if (before > 0 && e.tokenAmount > before * 0.01) {
          if (!s.creatorSold) log.warn(`creator sell detected on ${e.mint}`);
          s.creatorSold = true;
        }
      } else {
        s.creatorTokens += e.tokenAmount;
      }
    }

    // Rolling window for velocity metrics.
    s.recentTrades.push(e);
    this.pruneWindow(s, e.timestamp);

    return s;
  }

  /** Mark a token as migrated to an AMM. */
  onMigration(e: MigrationEvent): void {
    const s = this.states.get(e.mint);
    if (!s) return;
    s.migrated = true;
    s.pool = e.pool;
    s.bondingCurveProgress = 1;
    // Migration is a liquidity event; treat it as activity so freshness gates
    // work even when the per-token trade stream is unavailable (free tier).
    s.lastTradeAt = e.timestamp || Date.now();
    log.info(`token ${e.mint} migrated to ${e.pool}`);
  }

  // -------------------------------------------------------------------------
  // Accessors
  // -------------------------------------------------------------------------

  get(mint: string): TokenMarketState | undefined {
    return this.states.get(mint);
  }

  has(mint: string): boolean {
    return this.states.has(mint);
  }

  remove(mint: string): boolean {
    this.peakVSol.delete(mint);
    this.protectedMints.delete(mint);
    return this.states.delete(mint);
  }

  all(): TokenMarketState[] {
    return [...this.states.values()];
  }

  get size(): number {
    return this.states.size;
  }

  /** Mark a mint as never-evictable (e.g. we hold a position in it). */
  protect(mint: string): void {
    this.protectedMints.add(mint);
  }

  /** Allow a previously protected mint to be evicted again. */
  unprotect(mint: string): void {
    this.protectedMints.delete(mint);
  }

  // -------------------------------------------------------------------------
  // Velocity metrics (over the rolling recentTrades window)
  // -------------------------------------------------------------------------

  /** Buys per minute over the velocity window. */
  buysPerMin(mint: string): number {
    const s = this.states.get(mint);
    if (!s) return 0;
    this.pruneWindow(s, Date.now());
    const buys = s.recentTrades.filter((t) => t.txType === 'buy').length;
    return (buys * 60_000) / config.entries.velocityWindowMs;
  }

  /** Buy volume / sell volume over the window. Infinity when only buys. */
  buySellRatio(mint: string): number {
    const { buyVol, sellVol } = this.windowVolumes(mint);
    if (sellVol === 0) return buyVol > 0 ? Infinity : 0;
    return buyVol / sellVol;
  }

  /** Net SOL flow (buy volume - sell volume) over the window. */
  netFlowSol(mint: string): number {
    const { buyVol, sellVol } = this.windowVolumes(mint);
    return buyVol - sellVol;
  }

  /** % drop of curve SOL from its per-mint peak. 0 when at (or above) peak. */
  curveDrawdownPct(mint: string): number {
    const s = this.states.get(mint);
    const peak = this.peakVSol.get(mint);
    if (!s || peak === undefined || peak <= 0) return 0;
    const drop = ((peak - s.vSolInBondingCurve) / peak) * 100;
    return Math.max(0, drop);
  }

  private windowVolumes(mint: string): { buyVol: number; sellVol: number } {
    const s = this.states.get(mint);
    if (!s) return { buyVol: 0, sellVol: 0 };
    this.pruneWindow(s, Date.now());
    let buyVol = 0;
    let sellVol = 0;
    for (const t of s.recentTrades) {
      if (t.txType === 'buy') buyVol += t.solAmount;
      else sellVol += t.solAmount;
    }
    return { buyVol, sellVol };
  }

  /** Drop trades older than the velocity window. */
  private pruneWindow(s: TokenMarketState, now: number): void {
    const cutoff = now - config.entries.velocityWindowMs;
    // recentTrades is time-ordered; find the first still-fresh entry.
    let firstFresh = 0;
    while (firstFresh < s.recentTrades.length && s.recentTrades[firstFresh].timestamp < cutoff) {
      firstFresh++;
    }
    if (firstFresh > 0) s.recentTrades.splice(0, firstFresh);
  }

  // -------------------------------------------------------------------------
  // Eviction
  // -------------------------------------------------------------------------

  /**
   * Evict stale tokens (older than watchTimeoutMs) and enforce the
   * maxWatchedTokens budget by evicting the oldest first. Protected mints
   * (open positions) are never evicted. Returns evicted mints; onEvict is
   * invoked per mint so the caller can unsubscribe its trade stream.
   */
  pruneStale(onEvict?: (mint: string) => void): string[] {
    const now = Date.now();
    const evicted: string[] = [];

    const evict = (mint: string): void => {
      this.remove(mint);
      evicted.push(mint);
      try {
        onEvict?.(mint);
      } catch (err) {
        log.error(`onEvict callback failed for ${mint}: ${String(err)}`);
      }
    };

    // 1. Watch-timeout eviction.
    for (const s of [...this.states.values()]) {
      if (this.protectedMints.has(s.mint)) continue;
      if (now - s.createdAt > config.entries.watchTimeoutMs) evict(s.mint);
    }

    // 2. Budget enforcement — evict oldest first.
    if (this.states.size > config.entries.maxWatchedTokens) {
      const candidates = [...this.states.values()]
        .filter((s) => !this.protectedMints.has(s.mint))
        .sort((a, b) => a.createdAt - b.createdAt);
      let overBudget = this.states.size - config.entries.maxWatchedTokens;
      for (const s of candidates) {
        if (overBudget <= 0) break;
        evict(s.mint);
        overBudget--;
      }
    }

    if (evicted.length > 0) {
      log.debug(`evicted ${evicted.length} token(s); ${this.states.size} still watched`);
    }
    return evicted;
  }

  // -------------------------------------------------------------------------
  // Post-migration price fallback
  // -------------------------------------------------------------------------

  /**
   * Fetch the current SOL price of a token from DexScreener (best-liquidity
   * pair's priceNative). Returns null on any failure. Used after migration,
   * when bonding-curve reserves no longer reflect the live price.
   */
  async fetchDexScreenerPriceSol(mint: string): Promise<number | null> {
    const url = `${config.dexscreenerBaseUrl}/latest/dex/tokens/${mint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEXSCREENER_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        log.debug(`dexscreener ${res.status} for ${mint}`);
        return null;
      }
      const body = (await res.json()) as DexScreenerTokenResponse;
      const pairs = body.pairs ?? [];
      if (pairs.length === 0) return null;
      const best = pairs.reduce((a, b) =>
        (b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a,
      );
      const price = Number(best.priceNative);
      return Number.isFinite(price) && price > 0 ? price : null;
    } catch (err) {
      log.debug(`dexscreener fetch failed for ${mint}: ${String(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
