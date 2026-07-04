/**
 * Stats tracker — trade journal persistence, session stats, the daily-loss
 * circuit breaker, and a human-readable performance report.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { createLogger } from './logger';
import type { EntryMode, ExitReason, SessionStats, TradeRecord } from './types';

interface JournalFile {
  records: TradeRecord[];
  sessions: SessionStats[];
}

export class StatsTracker {
  private readonly log = createLogger('stats');
  private readonly journalPath: string;
  private records: TradeRecord[] = [];
  private priorSessions: SessionStats[] = [];
  private session: SessionStats;
  private haltedUntil = 0;

  constructor(startBalanceSol: number) {
    this.journalPath = path.join(config.dataDir, 'journal.json');
    this.session = {
      startedAt: Date.now(),
      startBalanceSol,
      trades: 0,
      wins: 0,
      losses: 0,
      pnlSol: 0,
      bestTradePct: 0,
      worstTradePct: 0,
      dailyPnlSol: 0,
    };
    this.load();
  }

  // ---------------------------------------------------------------------------
  // Persistence — must NEVER throw.
  // ---------------------------------------------------------------------------

  private load(): void {
    try {
      if (!fs.existsSync(this.journalPath)) return;
      const raw = fs.readFileSync(this.journalPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<JournalFile>;
      if (!parsed || !Array.isArray(parsed.records)) {
        throw new Error('journal missing records array');
      }
      this.records = parsed.records;
      this.priorSessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
      this.log.info(
        `loaded journal: ${this.records.length} trade(s), ${this.priorSessions.length} prior session(s)`,
      );
    } catch (e) {
      this.log.warn(
        `journal unreadable (${e instanceof Error ? e.message : String(e)}) — starting fresh`,
      );
      this.backupCorruptFile();
      this.records = [];
      this.priorSessions = [];
    }
  }

  private backupCorruptFile(): void {
    try {
      if (!fs.existsSync(this.journalPath)) return;
      const backup = `${this.journalPath}.corrupt-${Date.now()}`;
      fs.renameSync(this.journalPath, backup);
      this.log.warn(`backed up corrupt journal to ${backup}`);
    } catch {
      /* best effort — never crash on journal handling */
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      const data: JournalFile = {
        records: this.records,
        sessions: [...this.priorSessions, this.getSession()],
      };
      fs.writeFileSync(this.journalPath, JSON.stringify(data, null, 2));
    } catch (e) {
      this.log.error(`failed to save journal: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Recording
  // ---------------------------------------------------------------------------

  record(t: TradeRecord): void {
    this.records.push(t);
    this.session.trades += 1;
    if (t.pnlSol > 0) this.session.wins += 1;
    else this.session.losses += 1;
    this.session.pnlSol += t.pnlSol;
    this.session.bestTradePct = Math.max(this.session.bestTradePct, t.pnlPct);
    this.session.worstTradePct = Math.min(this.session.worstTradePct, t.pnlPct);
    this.session.dailyPnlSol = this.dailyPnlSol();
    this.save();
    this.log.debug(
      `recorded ${t.symbol} [${t.exitReason}] pnl ${t.pnlSol >= 0 ? '+' : ''}${t.pnlSol.toFixed(4)} SOL`,
    );
  }

  getSession(): SessionStats {
    return {
      ...this.session,
      dailyPnlSol: this.dailyPnlSol(),
      haltedUntil: this.haltedUntil > 0 ? this.haltedUntil : undefined,
    };
  }

  /** Sum of PnL across all journal records closed today (UTC). */
  dailyPnlSol(): number {
    const today = new Date().toISOString().slice(0, 10);
    let sum = 0;
    for (const r of this.records) {
      if (new Date(r.closedAt).toISOString().slice(0, 10) === today) sum += r.pnlSol;
    }
    return sum;
  }

  // ---------------------------------------------------------------------------
  // Circuit breaker
  // ---------------------------------------------------------------------------

  circuitBreakerTripped(balanceSol: number): boolean {
    const now = Date.now();
    if (now < this.haltedUntil) return true;

    // Stable denominator: the session's start balance (fall back to the
    // supplied balance if the tracker was constructed with 0, e.g. live mode).
    const denominator = this.session.startBalanceSol > 0 ? this.session.startBalanceSol : balanceSol;
    if (!(denominator > 0)) return false;

    const limit = -(config.risk.dailyLossLimitPct / 100) * denominator;
    if (this.dailyPnlSol() <= limit) {
      this.haltedUntil = now + config.risk.haltCooldownMin * 60_000;
      this.session.haltedUntil = this.haltedUntil;
      this.log.bad(
        `CIRCUIT BREAKER: daily PnL ${this.dailyPnlSol().toFixed(4)} SOL <= limit ${limit.toFixed(4)} SOL ` +
          `— halting until ${new Date(this.haltedUntil).toISOString()}`,
      );
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Reporting
  // ---------------------------------------------------------------------------

  report(): string {
    const rs = this.records;
    const lines: string[] = [];
    const s = this.getSession();
    lines.push('================ SNIPER PERFORMANCE REPORT ================');
    lines.push(
      `Session started ${new Date(s.startedAt).toISOString()} | start balance ${s.startBalanceSol.toFixed(4)} SOL`,
    );

    if (rs.length === 0) {
      lines.push('No trades recorded.');
      lines.push('===========================================================');
      return lines.join('\n');
    }

    const wins = rs.filter((r) => r.pnlSol > 0);
    const losses = rs.filter((r) => r.pnlSol <= 0);
    const totalPnl = rs.reduce((a, r) => a + r.pnlSol, 0);
    const winRate = (wins.length / rs.length) * 100;
    const avg = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const avgWinPct = avg(wins.map((r) => r.pnlPct));
    const avgLossPct = avg(losses.map((r) => r.pnlPct));
    const best = rs.reduce((a, b) => (b.pnlPct > a.pnlPct ? b : a));
    const worst = rs.reduce((a, b) => (b.pnlPct < a.pnlPct ? b : a));
    const sign = (n: number): string => (n >= 0 ? '+' : '');

    lines.push(`Total trades : ${rs.length} (W${wins.length} / L${losses.length})`);
    lines.push(`Win rate     : ${winRate.toFixed(1)}%`);
    lines.push(`Total PnL    : ${sign(totalPnl)}${totalPnl.toFixed(4)} SOL`);
    lines.push(`Avg win      : ${sign(avgWinPct)}${avgWinPct.toFixed(1)}%`);
    lines.push(`Avg loss     : ${sign(avgLossPct)}${avgLossPct.toFixed(1)}%`);
    lines.push(`Best trade   : ${sign(best.pnlPct)}${best.pnlPct.toFixed(1)}% (${best.symbol})`);
    lines.push(`Worst trade  : ${sign(worst.pnlPct)}${worst.pnlPct.toFixed(1)}% (${worst.symbol})`);
    lines.push(`Daily PnL    : ${sign(this.dailyPnlSol())}${this.dailyPnlSol().toFixed(4)} SOL (UTC today)`);

    // PnL by exit reason.
    lines.push('');
    lines.push('PnL by exit reason:');
    const byReason = new Map<ExitReason, { n: number; pnl: number }>();
    for (const r of rs) {
      const cur = byReason.get(r.exitReason) ?? { n: 0, pnl: 0 };
      cur.n += 1;
      cur.pnl += r.pnlSol;
      byReason.set(r.exitReason, cur);
    }
    for (const [reason, v] of [...byReason.entries()].sort((a, b) => b[1].pnl - a[1].pnl)) {
      lines.push(
        `  ${reason.padEnd(20)} ${String(v.n).padStart(3)} trade(s)  ${sign(v.pnl)}${v.pnl.toFixed(4)} SOL`,
      );
    }

    // PnL by entry mode.
    lines.push('');
    lines.push('PnL by mode:');
    const byMode = new Map<EntryMode, { n: number; pnl: number }>();
    for (const r of rs) {
      const cur = byMode.get(r.mode) ?? { n: 0, pnl: 0 };
      cur.n += 1;
      cur.pnl += r.pnlSol;
      byMode.set(r.mode, cur);
    }
    for (const [mode, v] of [...byMode.entries()].sort((a, b) => b[1].pnl - a[1].pnl)) {
      lines.push(
        `  ${mode.padEnd(20)} ${String(v.n).padStart(3)} trade(s)  ${sign(v.pnl)}${v.pnl.toFixed(4)} SOL`,
      );
    }

    // Last 10 trades.
    lines.push('');
    lines.push('Last 10 trades:');
    lines.push(
      `  ${'closed (UTC)'.padEnd(17)} ${'symbol'.padEnd(12)} ${'mode'.padEnd(13)} ${'exit'.padEnd(20)} ${'PnL SOL'.padStart(10)} ${'PnL %'.padStart(9)}`,
    );
    for (const r of rs.slice(-10)) {
      const when = new Date(r.closedAt).toISOString().slice(5, 16).replace('T', ' ');
      lines.push(
        `  ${when.padEnd(17)} ${r.symbol.slice(0, 12).padEnd(12)} ${r.mode.padEnd(13)} ${r.exitReason.padEnd(20)} ` +
          `${(sign(r.pnlSol) + r.pnlSol.toFixed(4)).padStart(10)} ${(sign(r.pnlPct) + r.pnlPct.toFixed(1) + '%').padStart(9)}`,
      );
    }
    lines.push('===========================================================');
    return lines.join('\n');
  }
}
