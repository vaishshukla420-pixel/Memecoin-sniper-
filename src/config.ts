import 'dotenv/config';

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`Config ${name} must be a number, got "${v}"`);
  return n;
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function str(name: string, def: string): string {
  return process.env[name] ?? def;
}

export const config = {
  // -------------------------------------------------------------------------
  // Mode & infrastructure
  // -------------------------------------------------------------------------
  /** Paper trading is the DEFAULT. Set PAPER=false only once you trust the edge. */
  paper: bool('PAPER', true),
  paperStartBalanceSol: num('PAPER_START_BALANCE_SOL', 10),

  rpcUrl: str('RPC_URL', 'https://api.mainnet-beta.solana.com'),
  /** PumpPortal websocket. Free for new-token + migration streams. */
  pumpPortalWsUrl: str('PUMPPORTAL_WS_URL', 'wss://pumpportal.fun/api/data'),
  pumpPortalApiKey: str('PUMPPORTAL_API_KEY', ''),
  pumpPortalTradeUrl: str('PUMPPORTAL_TRADE_URL', 'https://pumpportal.fun/api/trade-local'),
  jupiterBaseUrl: str('JUPITER_BASE_URL', 'https://lite-api.jup.ag/swap/v1'),
  rugcheckBaseUrl: str('RUGCHECK_BASE_URL', 'https://api.rugcheck.xyz/v1'),
  dexscreenerBaseUrl: str('DEXSCREENER_BASE_URL', 'https://api.dexscreener.com'),

  /** Base58-encoded secret key, or path via WALLET_KEYPAIR_PATH. NEVER commit. */
  walletSecretKey: str('WALLET_SECRET_KEY', ''),
  walletKeypairPath: str('WALLET_KEYPAIR_PATH', ''),

  // -------------------------------------------------------------------------
  // Bankroll & risk (survival first — you cannot compound from zero)
  // -------------------------------------------------------------------------
  risk: {
    /** Fraction of bankroll per LAUNCH_SNIPE position (highest variance). */
    launchSnipeRiskPct: num('LAUNCH_SNIPE_RISK_PCT', 1.0),
    /** Fraction of bankroll per MOMENTUM position. */
    momentumRiskPct: num('MOMENTUM_RISK_PCT', 2.0),
    /** Fraction of bankroll per MIGRATION position. */
    migrationRiskPct: num('MIGRATION_RISK_PCT', 1.5),
    minPositionSol: num('MIN_POSITION_SOL', 0.05),
    maxPositionSol: num('MAX_POSITION_SOL', 1.0),
    maxConcurrentPositions: num('MAX_CONCURRENT_POSITIONS', 3),
    /** Daily loss circuit breaker: halt if daily PnL <= -X% of bankroll. */
    dailyLossLimitPct: num('DAILY_LOSS_LIMIT_PCT', 6),
    /** Cooldown after circuit breaker trips (minutes). */
    haltCooldownMin: num('HALT_COOLDOWN_MIN', 720),
    /** Keep this much SOL untouched for fees. */
    feeReserveSol: num('FEE_RESERVE_SOL', 0.05),
  },

  // -------------------------------------------------------------------------
  // Entry modes
  // -------------------------------------------------------------------------
  entries: {
    launchSnipeEnabled: bool('LAUNCH_SNIPE_ENABLED', false), // highest risk — off by default
    momentumEnabled: bool('MOMENTUM_ENABLED', true),
    migrationEnabled: bool('MIGRATION_ENABLED', true),

    /** LAUNCH_SNIPE: max age of token when we buy (ms). Stale = missed. */
    launchMaxAgeMs: num('LAUNCH_MAX_AGE_MS', 4000),
    /** Creator initial buy as % of supply — too low = no skin, too high = dump risk. */
    creatorBuyMinPct: num('CREATOR_BUY_MIN_PCT', 1.0),
    creatorBuyMaxPct: num('CREATOR_BUY_MAX_PCT', 8.0),

    /** MOMENTUM: bonding-curve progress window where we hunt. */
    momentumMinProgress: num('MOMENTUM_MIN_PROGRESS', 0.10),
    momentumMaxProgress: num('MOMENTUM_MAX_PROGRESS', 0.60),
    /** Minimum unique buyers observed before a momentum entry. */
    momentumMinUniqueBuyers: num('MOMENTUM_MIN_UNIQUE_BUYERS', 15),
    /** Buys-per-minute over the rolling window required. */
    momentumMinBuysPerMin: num('MOMENTUM_MIN_BUYS_PER_MIN', 8),
    /** Buy volume must exceed sell volume by this ratio. */
    momentumMinBuySellRatio: num('MOMENTUM_MIN_BUY_SELL_RATIO', 1.6),
    /** Rolling window for velocity metrics (ms). */
    velocityWindowMs: num('VELOCITY_WINDOW_MS', 120_000),
    /** Watch a token for at most this long before giving up (ms). */
    watchTimeoutMs: num('WATCH_TIMEOUT_MS', 30 * 60_000),
    /** Max tokens tracked simultaneously (memory / subscription budget). */
    maxWatchedTokens: num('MAX_WATCHED_TOKENS', 60),

    /** Minimum aggregate safety score (0-100) to allow entry. */
    minSafetyScore: num('MIN_SAFETY_SCORE', 65),

    slippage: {
      launchSnipePct: num('SLIPPAGE_LAUNCH_PCT', 25),
      momentumPct: num('SLIPPAGE_MOMENTUM_PCT', 15),
      migrationPct: num('SLIPPAGE_MIGRATION_PCT', 15),
      exitPct: num('SLIPPAGE_EXIT_PCT', 30), // getting OUT matters more than price
    },
    priorityFeeSol: num('PRIORITY_FEE_SOL', 0.0005),
    exitPriorityFeeSol: num('EXIT_PRIORITY_FEE_SOL', 0.001),
  },

  // -------------------------------------------------------------------------
  // Safety gates
  // -------------------------------------------------------------------------
  safety: {
    /** Require socials (twitter/telegram/website) in metadata. */
    requireSocials: bool('REQUIRE_SOCIALS', true),
    /** Max % of supply held by top 10 holders (excluding bonding curve). */
    maxTop10HolderPct: num('MAX_TOP10_HOLDER_PCT', 30),
    /** Max % of supply the creator may hold at entry time. */
    maxCreatorHoldPct: num('MAX_CREATOR_HOLD_PCT', 8),
    /** Creator wallet must hold at least this much SOL (dust wallets rug). */
    minCreatorBalanceSol: num('MIN_CREATOR_BALANCE_SOL', 0.3),
    /** If >= this many buys land in the same slot as creation → bundled snipers. */
    bundleBuyThreshold: num('BUNDLE_BUY_THRESHOLD', 4),
    /** Use rugcheck.xyz external report (soft signal). */
    useRugcheck: bool('USE_RUGCHECK', true),
    /** Hard-fail if RugCheck reports these risk names. */
    rugcheckHardRisks: str(
      'RUGCHECK_HARD_RISKS',
      'freeze authority,mint authority,honeypot',
    ),
    /** Name/symbol blacklist (comma separated, case-insensitive substring). */
    nameBlacklist: str('NAME_BLACKLIST', 'test,airdrop,elonsol,presale,whitelist'),
    /** Skip tokens whose creator we've seen rug this session. */
    blacklistRuggedCreators: bool('BLACKLIST_RUGGED_CREATORS', true),
    /** How long safety-check results stay fresh (ms). */
    reportTtlMs: num('SAFETY_REPORT_TTL_MS', 60_000),
  },

  // -------------------------------------------------------------------------
  // Exits — this is where the money is actually made
  // -------------------------------------------------------------------------
  exits: {
    /** TP1: sell tp1SellPct% of position at +tp1GainPct%. Default: half off at 2x. */
    tp1GainPct: num('TP1_GAIN_PCT', 100),
    tp1SellPct: num('TP1_SELL_PCT', 50),
    /** TP2: sell tp2SellPct% of the REMAINDER at +tp2GainPct%. */
    tp2GainPct: num('TP2_GAIN_PCT', 200),
    tp2SellPct: num('TP2_SELL_PCT', 50),
    /** Trailing stop on the runner: exit if price drops X% from peak. */
    trailingStopPct: num('TRAILING_STOP_PCT', 30),
    /** Trailing stop only arms after TP1 (before that, hard SL governs). */
    hardStopLossPct: num('HARD_STOP_LOSS_PCT', 35),
    /** Time stop: if position age > timeStopMin and gain < timeStopMinGainPct, exit. */
    timeStopMin: num('TIME_STOP_MIN', 15),
    timeStopMinGainPct: num('TIME_STOP_MIN_GAIN_PCT', 20),
    /** Emergency: creator sold more than this % of their stack → dump everything. */
    devSellExitPct: num('DEV_SELL_EXIT_PCT', 50),
    /** Emergency: single sell larger than this % of curve SOL → whale dump. */
    whaleDumpCurvePct: num('WHALE_DUMP_CURVE_PCT', 12),
    /** Emergency: curve SOL dropped this % from its peak → liquidity drain. */
    liquidityDrainPct: num('LIQUIDITY_DRAIN_PCT', 40),
    /** Position check interval (ms). */
    monitorIntervalMs: num('MONITOR_INTERVAL_MS', 1500),
  },

  // -------------------------------------------------------------------------
  // Misc
  // -------------------------------------------------------------------------
  dataDir: str('DATA_DIR', './data'),
  logLevel: str('LOG_LEVEL', 'info') as 'debug' | 'info' | 'warn' | 'error',
} as const;

export type Config = typeof config;

/** Sanity-check config at startup; throw with a readable message if insane. */
export function validateConfig(): void {
  const c = config;
  const problems: string[] = [];
  if (!c.paper && !c.walletSecretKey && !c.walletKeypairPath) {
    problems.push('Live mode (PAPER=false) requires WALLET_SECRET_KEY or WALLET_KEYPAIR_PATH.');
  }
  if (c.risk.maxConcurrentPositions < 1) problems.push('MAX_CONCURRENT_POSITIONS must be >= 1');
  if (c.exits.tp1GainPct <= 0) problems.push('TP1_GAIN_PCT must be > 0');
  if (c.exits.hardStopLossPct <= 0 || c.exits.hardStopLossPct >= 100) {
    problems.push('HARD_STOP_LOSS_PCT must be between 0 and 100');
  }
  if (c.risk.launchSnipeRiskPct > 5 || c.risk.momentumRiskPct > 5 || c.risk.migrationRiskPct > 5) {
    problems.push('Per-trade risk > 5% of bankroll is how accounts die. Refusing.');
  }
  if (problems.length) {
    throw new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
  }
}
