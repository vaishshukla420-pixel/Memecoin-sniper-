/**
 * PumpPortal websocket client.
 *
 * Streams new pump.fun token creations, per-token trades, and migrations.
 * Emits typed events and handles reconnection, heartbeats and subscription
 * replay so the rest of the bot can treat the feed as always-on.
 *
 * Events:
 *   'newToken'     (NewTokenEvent)
 *   'trade'        (TokenTradeEvent)
 *   'migration'    (MigrationEvent)
 *   'open'         ()
 *   'disconnected' ()
 */

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { config } from '../config';
import { createLogger } from '../logger';
import { MigrationEvent, NewTokenEvent, TokenTradeEvent, Venue } from '../types';

const log = createLogger('pumpportal');

/** Raw shape of any message PumpPortal may send. All fields optional — parse defensively. */
interface RawMessage {
  signature?: string;
  mint?: string;
  traderPublicKey?: string;
  txType?: string;
  // create-only
  initialBuy?: number;
  name?: string;
  symbol?: string;
  uri?: string;
  // trade-only
  tokenAmount?: number;
  newTokenBalance?: number;
  // shared
  solAmount?: number;
  bondingCurveKey?: string;
  vTokensInBondingCurve?: number;
  vSolInBondingCurve?: number;
  marketCapSol?: number;
  pool?: string;
  // acks / errors
  message?: string;
  errors?: unknown;
}

const VENUES: readonly Venue[] = ['pump', 'pump-amm', 'raydium', 'auto'];

function toVenue(pool: string | undefined, def: Venue): Venue {
  return pool !== undefined && (VENUES as readonly string[]).includes(pool)
    ? (pool as Venue)
    : def;
}

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const PING_INTERVAL_MS = 30_000;
const STALE_TIMEOUT_MS = 60_000;

export class PumpPortalClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private closed = false;
  /** Set when the server rejects trade-stream subscriptions (free tier). */
  private tradeStreamDenied = false;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private staleTimer: NodeJS.Timeout | null = null;
  /** Mints with an active (or desired) trade subscription — replayed on reconnect. */
  private readonly tradeSubscriptions = new Set<string>();

  /** Open the websocket. Safe to call once; reconnects are automatic. */
  connect(): void {
    this.closed = false;
    this.openSocket();
  }

  /** Intentional shutdown — closes the socket and disables reconnection. */
  close(): void {
    this.closed = true;
    this.clearTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.close();
      } catch (err) {
        log.debug(`close() error: ${String(err)}`);
      }
    }
    log.info('client closed');
  }

  /** Subscribe to trade events for the given mints. Queued if the socket is down. */
  subscribeTokenTrades(mints: string[]): void {
    if (this.tradeStreamDenied) return; // free tier — server rejects these
    const fresh = mints.filter((m) => !this.tradeSubscriptions.has(m));
    for (const m of fresh) this.tradeSubscriptions.add(m);
    if (fresh.length > 0) {
      this.send({ method: 'subscribeTokenTrade', keys: fresh });
    }
  }

  /** Unsubscribe from trade events for the given mints. */
  unsubscribeTokenTrades(mints: string[]): void {
    if (this.tradeStreamDenied) return;
    const active = mints.filter((m) => this.tradeSubscriptions.has(m));
    for (const m of active) this.tradeSubscriptions.delete(m);
    if (active.length > 0) {
      this.send({ method: 'unsubscribeTokenTrade', keys: active });
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private buildUrl(): string {
    const base = config.pumpPortalWsUrl;
    return config.pumpPortalApiKey
      ? `${base}?api-key=${encodeURIComponent(config.pumpPortalApiKey)}`
      : base;
  }

  private openSocket(): void {
    if (this.closed) return;
    try {
      const ws = new WebSocket(this.buildUrl());
      this.ws = ws;

      ws.on('open', () => this.handleOpen(ws));
      ws.on('message', (data: WebSocket.RawData) => this.handleMessage(data));
      ws.on('pong', () => this.armStaleTimer());
      ws.on('error', (err: Error) => {
        log.warn(`websocket error: ${err.message}`);
      });
      ws.on('close', (code: number, reason: Buffer) => {
        this.handleClose(ws, code, reason.toString());
      });
    } catch (err) {
      log.error(`failed to open websocket: ${String(err)}`);
      this.scheduleReconnect();
    }
  }

  private handleOpen(ws: WebSocket): void {
    if (ws !== this.ws || this.closed) return;
    try {
      this.backoffMs = INITIAL_BACKOFF_MS;
      log.info(`connected to ${config.pumpPortalWsUrl}`);
      this.send({ method: 'subscribeNewToken' });
      this.send({ method: 'subscribeMigration' });
      // Replay per-token trade subscriptions after a reconnect.
      if (this.tradeSubscriptions.size > 0) {
        this.send({ method: 'subscribeTokenTrade', keys: [...this.tradeSubscriptions] });
        log.info(`re-subscribed to ${this.tradeSubscriptions.size} token trade stream(s)`);
      }
      this.startHeartbeat();
      this.emit('open');
    } catch (err) {
      log.error(`open handler error: ${String(err)}`);
    }
  }

  private handleClose(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.ws) return; // an old socket we already replaced
    this.ws = null;
    this.clearTimers();
    try {
      this.emit('disconnected');
    } catch (err) {
      log.error(`disconnected handler error: ${String(err)}`);
    }
    if (this.closed) return;
    log.warn(`disconnected (code=${code}${reason ? ` reason=${reason}` : ''})`);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    log.info(`reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private send(payload: Record<string, unknown>): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // Subscriptions are tracked in this.tradeSubscriptions and replayed on
      // open; base subscriptions are always sent on open. Nothing else to do.
      log.debug(`socket not open, deferring send: ${JSON.stringify(payload)}`);
      return;
    }
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      log.warn(`send failed: ${String(err)}`);
    }
  }

  // ------------------------------- heartbeat --------------------------------

  private startHeartbeat(): void {
    this.clearTimers();
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch (err) {
          log.debug(`ping failed: ${String(err)}`);
        }
      }
    }, PING_INTERVAL_MS);
    this.armStaleTimer();
  }

  /** (Re)arm the no-traffic watchdog. Called on every inbound message/pong. */
  private armStaleTimer(): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    if (this.closed) return;
    this.staleTimer = setTimeout(() => {
      log.warn(`no messages for ${STALE_TIMEOUT_MS}ms — terminating socket to force reconnect`);
      const ws = this.ws;
      if (ws) {
        try {
          ws.terminate(); // 'close' event fires → reconnect
        } catch (err) {
          log.debug(`terminate failed: ${String(err)}`);
          this.handleClose(ws, -1, 'stale-terminate-failed');
        }
      }
    }, STALE_TIMEOUT_MS);
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.staleTimer) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
  }

  // ------------------------------- parsing ----------------------------------

  private handleMessage(data: WebSocket.RawData): void {
    this.armStaleTimer();
    let raw: RawMessage;
    try {
      raw = JSON.parse(data.toString()) as RawMessage;
    } catch {
      log.debug(`unparseable message: ${data.toString().slice(0, 200)}`);
      return;
    }
    try {
      this.dispatch(raw);
    } catch (err) {
      log.error(`error handling message: ${String(err)}`);
    }
  }

  private dispatch(raw: RawMessage): void {
    if (raw === null || typeof raw !== 'object') return;

    // Subscription acks / server errors look like { message: '...' }.
    if (raw.message !== undefined && raw.mint === undefined) {
      // Free-tier connections cannot subscribe to per-token trade streams.
      // Surface this once so the bot can degrade gracefully.
      if (String(raw.message).includes('only available when connecting with an API key')) {
        if (!this.tradeStreamDenied) {
          this.tradeStreamDenied = true;
          this.emit('tradeStreamDenied');
        }
        return;
      }
      log.debug(`server message: ${raw.message}`);
      return;
    }
    if (!raw.mint || !raw.txType) {
      log.debug(`ignoring message without mint/txType: ${JSON.stringify(raw).slice(0, 200)}`);
      return;
    }

    switch (raw.txType) {
      case 'create':
        this.emit('newToken', this.toNewToken(raw));
        break;
      case 'buy':
      case 'sell':
        this.emit('trade', this.toTrade(raw, raw.txType));
        break;
      case 'migrate':
        this.emit('migration', this.toMigration(raw));
        break;
      default:
        log.debug(`unknown txType "${raw.txType}" for mint ${raw.mint}`);
    }
  }

  private toNewToken(raw: RawMessage): NewTokenEvent {
    return {
      mint: raw.mint ?? '',
      name: raw.name ?? '',
      symbol: raw.symbol ?? '',
      uri: raw.uri ?? '',
      creator: raw.traderPublicKey ?? '',
      initialBuyTokens: raw.initialBuy ?? 0,
      initialBuySol: raw.solAmount ?? 0,
      marketCapSol: raw.marketCapSol ?? 0,
      bondingCurveKey: raw.bondingCurveKey ?? '',
      vTokensInBondingCurve: raw.vTokensInBondingCurve ?? 0,
      vSolInBondingCurve: raw.vSolInBondingCurve ?? 0,
      pool: toVenue(raw.pool, 'pump'),
      detectedAt: Date.now(),
    };
  }

  private toTrade(raw: RawMessage, txType: 'buy' | 'sell'): TokenTradeEvent {
    return {
      mint: raw.mint ?? '',
      txType,
      trader: raw.traderPublicKey ?? '',
      solAmount: raw.solAmount ?? 0,
      tokenAmount: raw.tokenAmount ?? 0,
      marketCapSol: raw.marketCapSol ?? 0,
      vTokensInBondingCurve: raw.vTokensInBondingCurve ?? 0,
      vSolInBondingCurve: raw.vSolInBondingCurve ?? 0,
      pool: toVenue(raw.pool, 'pump'),
      timestamp: Date.now(),
    };
  }

  private toMigration(raw: RawMessage): MigrationEvent {
    return {
      mint: raw.mint ?? '',
      // pump.fun now migrates to its own AMM; 'raydium' is the legacy default.
      pool: toVenue(raw.pool, 'raydium'),
      timestamp: Date.now(),
    };
  }
}
