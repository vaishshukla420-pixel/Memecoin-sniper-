/**
 * Shared types for the memecoin sniper bot.
 * Every module codes against these contracts.
 */

// ---------------------------------------------------------------------------
// Token lifecycle
// ---------------------------------------------------------------------------

/** Which venue a token currently trades on. */
export type Venue = 'pump' | 'pump-amm' | 'raydium' | 'auto';

/** A newly created pump.fun token, as seen on the PumpPortal websocket. */
export interface NewTokenEvent {
  mint: string;
  name: string;
  symbol: string;
  uri: string; // metadata URI (ipfs)
  creator: string; // creator wallet (traderPublicKey on create event)
  /** Creator's initial buy, in tokens. */
  initialBuyTokens: number;
  /** Creator's initial buy, in SOL. */
  initialBuySol: number;
  /** Market cap in SOL at creation. */
  marketCapSol: number;
  bondingCurveKey: string;
  vTokensInBondingCurve: number;
  vSolInBondingCurve: number;
  pool: Venue;
  detectedAt: number; // Date.now() when we saw it
}

/** A trade event for a token we are watching. */
export interface TokenTradeEvent {
  mint: string;
  txType: 'buy' | 'sell';
  trader: string; // traderPublicKey
  solAmount: number;
  tokenAmount: number;
  marketCapSol: number;
  vTokensInBondingCurve: number;
  vSolInBondingCurve: number;
  pool: Venue;
  timestamp: number;
}

/** A pump.fun token graduating to an AMM (Raydium / PumpSwap). */
export interface MigrationEvent {
  mint: string;
  pool: Venue;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Live market state we accumulate per token
// ---------------------------------------------------------------------------

export interface TokenMarketState {
  mint: string;
  creator: string;
  createdAt: number;
  /** Latest price in SOL per token (from bonding curve reserves). */
  priceSol: number;
  marketCapSol: number;
  /** 0..1 — progress toward Raydium graduation (~85 SOL in curve). */
  bondingCurveProgress: number;
  vSolInBondingCurve: number;
  vTokensInBondingCurve: number;
  buyCount: number;
  sellCount: number;
  buyVolumeSol: number;
  sellVolumeSol: number;
  uniqueBuyers: Set<string>;
  /** Trades in the most recent rolling window (for velocity metrics). */
  recentTrades: TokenTradeEvent[];
  /** Net tokens held by the creator (initial buy minus creator sells). */
  creatorTokens: number;
  creatorSold: boolean;
  migrated: boolean;
  pool: Venue;
  lastTradeAt: number;
}

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface SafetyCheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  /** Contribution to score, 0..weight (only meaningful for scored checks). */
  score: number;
  weight: number;
}

export interface SafetyReport {
  mint: string;
  results: SafetyCheckResult[];
  /** true if any hard check failed — never trade these. */
  hardFail: boolean;
  /** 0..100 aggregate quality score across soft checks. */
  score: number;
  ranAt: number;
}

// ---------------------------------------------------------------------------
// Strategy
// ---------------------------------------------------------------------------

export type EntryMode = 'LAUNCH_SNIPE' | 'MOMENTUM' | 'MIGRATION';

export interface EntryDecision {
  enter: boolean;
  mode: EntryMode;
  mint: string;
  /** Position size in SOL. */
  sizeSol: number;
  /** Slippage percent to use for the buy (e.g. 25 = 25%). */
  slippagePct: number;
  reason: string;
  score: number;
}

// ---------------------------------------------------------------------------
// Trading
// ---------------------------------------------------------------------------

export interface TradeRequest {
  action: 'buy' | 'sell';
  mint: string;
  /** For buys: SOL amount. For sells: token amount, or 'ALL' / percentage handled by caller. */
  amountSol?: number;
  amountTokens?: number;
  /** Sell percentage 1-100 as alternative to amountTokens. */
  sellPct?: number;
  slippagePct: number;
  pool: Venue;
  /** Priority fee in SOL. */
  priorityFeeSol: number;
}

export interface TradeResult {
  ok: boolean;
  signature?: string;
  /** Actual SOL spent (buy) or received (sell), net of fees. */
  solAmount: number;
  /** Actual tokens received (buy) or sold (sell). */
  tokenAmount: number;
  /** Effective fill price SOL/token. */
  fillPriceSol: number;
  error?: string;
  paper: boolean;
}

/** Common interface implemented by both the live executor and the paper simulator. */
export interface TradeExecutor {
  execute(req: TradeRequest, state: TokenMarketState): Promise<TradeResult>;
  /** Wallet / paper-wallet SOL balance. */
  getBalanceSol(): Promise<number>;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

export type ExitReason =
  | 'TP1'
  | 'TP2'
  | 'TRAILING_STOP'
  | 'STOP_LOSS'
  | 'TIME_STOP'
  | 'DEV_SELL'
  | 'WHALE_DUMP'
  | 'RUG_LIQUIDITY_DRAIN'
  | 'MIGRATION_STALL'
  | 'MANUAL'
  | 'SHUTDOWN';

export interface PositionLeg {
  action: 'buy' | 'sell';
  solAmount: number;
  tokenAmount: number;
  priceSol: number;
  reason?: ExitReason | 'ENTRY';
  signature?: string;
  at: number;
}

export interface Position {
  mint: string;
  symbol: string;
  mode: EntryMode;
  openedAt: number;
  entryPriceSol: number;
  entrySol: number; // SOL invested
  tokensHeld: number;
  tokensInitial: number;
  peakPriceSol: number;
  tp1Done: boolean;
  tp2Done: boolean;
  legs: PositionLeg[];
  status: 'open' | 'closed';
  closedAt?: number;
  realizedSol: number; // SOL received back so far
  exitReason?: ExitReason;
}

// ---------------------------------------------------------------------------
// Stats / journal
// ---------------------------------------------------------------------------

export interface TradeRecord {
  mint: string;
  symbol: string;
  mode: EntryMode;
  openedAt: number;
  closedAt: number;
  entrySol: number;
  exitSol: number;
  pnlSol: number;
  pnlPct: number;
  exitReason: ExitReason;
  safetyScore: number;
  paper: boolean;
}

export interface SessionStats {
  startedAt: number;
  startBalanceSol: number;
  trades: number;
  wins: number;
  losses: number;
  pnlSol: number;
  bestTradePct: number;
  worstTradePct: number;
  dailyPnlSol: number;
  haltedUntil?: number;
}
