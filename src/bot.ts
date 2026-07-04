import { Connection } from '@solana/web3.js';
import { config, validateConfig } from './config';
import { createLogger } from './logger';
import { PumpPortalClient } from './detection/pumpportal';
import { MarketTracker } from './detection/pricefeed';
import { SafetyChecker } from './safety';
import { StrategyEngine } from './strategy/engine';
import { scoreOpportunity } from './strategy/scorer';
import { PositionManager } from './positions/manager';
import { LiveExecutor } from './trading/executor';
import { PaperExecutor } from './trading/paper';
import { StatsTracker } from './stats';
import { loadKeypair, maskKey } from './wallet';
import type {
  EntryMode,
  NewTokenEvent,
  TokenMarketState,
  TradeExecutor,
  TradeRecord,
} from './types';

const log = createLogger('bot');

/** Metadata we keep about tokens we're watching (needed for safety checks). */
interface WatchedToken {
  event: NewTokenEvent;
  evaluating: boolean;
  lastEvalAt: number;
  passedHard: boolean | null; // null = not yet checked
}

export class SniperBot {
  private connection: Connection;
  private portal: PumpPortalClient;
  private market: MarketTracker;
  private safety: SafetyChecker;
  private strategy: StrategyEngine;
  private positions: PositionManager;
  private executor: TradeExecutor;
  private stats: StatsTracker;
  private watched = new Map<string, WatchedToken>();
  private tickTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private startBalanceSol = 0;
  /** False once PumpPortal rejects trade-stream subscriptions (free tier). */
  private tradeDataAvailable = true;
  /** Minimum ms between full strategy evaluations of the same mint. */
  private static readonly EVAL_INTERVAL_MS = 5_000;

  constructor() {
    validateConfig();
    this.connection = new Connection(config.rpcUrl, 'confirmed');
    this.portal = new PumpPortalClient();
    this.market = new MarketTracker();
    this.safety = new SafetyChecker(this.connection);
    this.strategy = new StrategyEngine();

    if (config.paper) {
      this.executor = new PaperExecutor();
      log.info('Mode: PAPER TRADING (simulated fills on live market data)');
    } else {
      const kp = loadKeypair();
      this.executor = new LiveExecutor(this.connection, kp);
      log.warn(`Mode: LIVE TRADING with wallet ${maskKey(kp.publicKey.toBase58())} — real money at risk`);
    }
    this.positions = new PositionManager(this.executor, { paper: config.paper });
    this.stats = new StatsTracker(config.paper ? config.paperStartBalanceSol : 0);
  }

  async start(): Promise<void> {
    this.startBalanceSol = await this.executor.getBalanceSol();
    log.info(`Starting balance: ${this.startBalanceSol.toFixed(4)} SOL`);
    if (this.startBalanceSol <= config.risk.feeReserveSol) {
      throw new Error('Balance too low to trade (below fee reserve).');
    }

    this.wireEvents();
    this.portal.connect();

    // Position monitor loop — exits are where the money is made; keep it tight.
    this.tickTimer = setInterval(() => {
      this.positions
        .tick(
          (mint) => this.market.get(mint),
          (mint) => this.market.curveDrawdownPct(mint),
        )
        .catch((e) => log.error(`tick error: ${e instanceof Error ? e.message : e}`));
    }, config.exits.monitorIntervalMs);

    // Watchlist hygiene — evict stale tokens and unsubscribe their trade feeds.
    this.pruneTimer = setInterval(() => this.prune(), 30_000);

    // Heartbeat status line.
    this.statusTimer = setInterval(() => this.logStatus(), 60_000);

    log.good('Sniper bot is live. Hunting…');
  }

  private wireEvents(): void {
    this.portal.on('newToken', (e: NewTokenEvent) => this.onNewToken(e));
    this.portal.on('trade', (e) => this.onTrade(e));
    this.portal.on('migration', (e) => {
      this.market.onMigration(e);
      const w = this.watched.get(e.mint);
      if (w) {
        log.info(`⬆ ${w.event.symbol} migrated to ${e.pool} — evaluating migration snipe`);
        void this.evaluate(e.mint);
      }
    });
    this.portal.on('disconnected', () => log.warn('PumpPortal disconnected — reconnecting'));
    this.portal.on('tradeStreamDenied', () => {
      if (!this.tradeDataAvailable) return;
      this.tradeDataAvailable = false;
      log.warn(
        'PumpPortal rejected per-token trade streams (requires an API key funded with ≥0.02 SOL). ' +
          'Degrading gracefully: MOMENTUM entries disabled; MIGRATION entries use recency-only gating; ' +
          'LAUNCH_SNIPE unaffected. Set PUMPPORTAL_API_KEY in .env for full momentum data.',
      );
    });

    this.positions.on('opened', (p) => {
      this.market.protect(p.mint);
      log.good(
        `OPENED ${p.symbol} [${p.mode}] size ${p.entrySol.toFixed(3)} SOL @ ${p.entryPriceSol.toExponential(3)} SOL/token`,
      );
    });
    this.positions.on('closed', (_p, record: TradeRecord) => {
      this.market.unprotect(record.mint);
      this.stats.record(record);
      const sign = record.pnlSol >= 0 ? '+' : '';
      const line = `CLOSED ${record.symbol} [${record.exitReason}] PnL ${sign}${record.pnlSol.toFixed(4)} SOL (${sign}${record.pnlPct.toFixed(1)}%)`;
      if (record.pnlSol >= 0) log.good(line);
      else log.bad(line);
    });
    this.positions.on('rug', (mint: string, creator: string) => {
      log.bad(`RUG detected on ${mint} — blacklisting creator ${creator}`);
      this.safety.markRugged(creator);
    });
  }

  private onNewToken(e: NewTokenEvent): void {
    if (this.shuttingDown) return;
    const state = this.market.onNewToken(e);
    this.safety.creators.recordLaunch(e.creator);
    this.watched.set(e.mint, { event: e, evaluating: false, lastEvalAt: 0, passedHard: null });
    // Subscribe to its trade stream so momentum metrics accumulate.
    this.portal.subscribeTokenTrades([e.mint]);
    log.debug(`👀 new token ${e.symbol} (${e.mint.slice(0, 8)}…) creator buy ${e.initialBuySol.toFixed(2)} SOL`);

    // Launch sniping evaluates immediately; momentum waits for data.
    if (config.entries.launchSnipeEnabled && state) void this.evaluate(e.mint);
  }

  private onTrade(e: { mint: string }): void {
    const state = this.market.onTrade(e as never);
    if (!state) return;
    // Emergency exit fast-path for open positions.
    this.positions.onTrade(e as never, state);
    // Re-evaluate entry opportunities at a bounded rate.
    const w = this.watched.get(e.mint);
    if (w && !this.positions.get(e.mint) && Date.now() - w.lastEvalAt > SniperBot.EVAL_INTERVAL_MS) {
      void this.evaluate(e.mint);
    }
  }

  private async evaluate(mint: string): Promise<void> {
    const w = this.watched.get(mint);
    const state = this.market.get(mint);
    if (!w || !state || w.evaluating || this.shuttingDown) return;
    if (this.positions.get(mint)) return;
    w.evaluating = true;
    w.lastEvalAt = Date.now();
    try {
      const balance = await this.executor.getBalanceSol();
      const halted = this.stats.circuitBreakerTripped(this.startBalanceSol || balance);
      if (halted) return;

      // Cheap pre-gates before spending RPC calls on safety checks.
      const pre = this.strategy.decide(state, { mint, results: [], hardFail: false, score: 100, ranAt: Date.now() }, {
        balanceSol: balance,
        openPositions: this.positions.count,
        hasPosition: !!this.positions.get(mint),
        halted,
        tradeDataAvailable: this.tradeDataAvailable,
      });
      if (!pre) return; // no mode wants this token right now

      const report = await this.safety.runChecks(state, {
        name: w.event.name,
        symbol: w.event.symbol,
        uri: w.event.uri,
        bondingCurveKey: w.event.bondingCurveKey,
        initialBuyTokens: w.event.initialBuyTokens,
      });
      w.passedHard = !report.hardFail;
      if (report.hardFail) {
        const fails = report.results.filter((r) => r.status === 'fail').map((r) => r.name);
        log.debug(`✗ ${w.event.symbol} hard-failed safety: ${fails.join(', ')}`);
        this.drop(mint);
        return;
      }

      const decision = this.strategy.decide(state, report, {
        balanceSol: balance,
        openPositions: this.positions.count,
        hasPosition: !!this.positions.get(mint),
        halted,
        tradeDataAvailable: this.tradeDataAvailable,
      });
      if (!decision || !decision.enter) return;

      const { score, breakdown } = scoreOpportunity(state, report, decision.mode);
      if (score < config.entries.minSafetyScore) {
        log.debug(`✗ ${w.event.symbol} score ${score} < ${config.entries.minSafetyScore}`);
        return;
      }

      log.info(
        `🎯 ENTRY ${w.event.symbol} [${decision.mode}] score ${score} — ${decision.reason}\n    ${breakdown.join('\n    ')}`,
      );
      await this.positions.openPosition(decision, state, w.event.symbol, score);
    } catch (e) {
      log.error(`evaluate(${mint.slice(0, 8)}…) failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      w.evaluating = false;
    }
  }

  private drop(mint: string): void {
    if (this.positions.get(mint)) return; // never drop tokens we hold
    this.watched.delete(mint);
    this.market.remove(mint);
    this.portal.unsubscribeTokenTrades([mint]);
  }

  private prune(): void {
    const evicted = this.market.pruneStale((mint) => {
      this.watched.delete(mint);
      this.portal.unsubscribeTokenTrades([mint]);
    });
    if (evicted.length) log.debug(`pruned ${evicted.length} stale tokens`);
  }

  private logStatus(): void {
    void (async () => {
      const bal = await this.executor.getBalanceSol();
      const s = this.stats.getSession();
      log.info(
        `status | balance ${bal.toFixed(3)} SOL | open ${this.positions.count} | watching ${this.market.size} | ` +
          `trades ${s.trades} (W${s.wins}/L${s.losses}) | day PnL ${this.stats.dailyPnlSol().toFixed(4)} SOL`,
      );
    })();
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    log.warn('Shutting down — closing all open positions…');
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.statusTimer) clearInterval(this.statusTimer);
    try {
      await this.positions.closeAll('SHUTDOWN');
    } catch (e) {
      log.error(`closeAll failed: ${e instanceof Error ? e.message : e}`);
    }
    this.portal.close();
    // eslint-disable-next-line no-console
    console.log('\n' + this.stats.report());
  }

  getStats(): StatsTracker {
    return this.stats;
  }
}

export type { EntryMode, TokenMarketState };
