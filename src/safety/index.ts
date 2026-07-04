/**
 * SafetyChecker — orchestrates all rug-pull filters and aggregates them into
 * a SafetyReport with a hardFail flag (never trade) and a 0-100 soft score.
 */
import { Connection } from '@solana/web3.js';
import type { SafetyCheckResult, SafetyReport, TokenMarketState } from '../types';
import { config } from '../config';
import { createLogger } from '../logger';
import { checkMintAuthorities, getTokenSupply } from './mintChecks';
import { checkHolderDistribution } from './holders';
import { checkCreator, CreatorRegistry } from './creator';
import { checkMetadata } from './metadata';
import { checkRugcheck } from './rugcheck';

const log = createLogger('safety');

const BLACKLIST_WEIGHT = 10;
const CHECK_TIMEOUT_MS = 10_000;

/** Checks whose 'fail' status means hard fail — never trade the token. */
const BASE_HARD_CHECKS: readonly string[] = [
  'mint-authority-revoked',
  'freeze-authority-revoked',
  'name-blacklist',
  'creator-not-blacklisted',
  'creator-not-dumping',
  'rugcheck-hard-risks',
];

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Run a check group; convert any escaped exception/timeout into a warn result. */
async function guard(
  label: string,
  fn: () => Promise<SafetyCheckResult[]>,
): Promise<SafetyCheckResult[]> {
  try {
    return await withTimeout(fn(), CHECK_TIMEOUT_MS, label);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`check group "${label}" errored: ${reason}`);
    return [
      {
        name: label,
        status: 'warn',
        detail: `check group errored (${reason})`,
        score: 0,
        weight: 0,
      },
    ];
  }
}

export class SafetyChecker {
  public readonly creators: CreatorRegistry;
  private readonly connection: Connection;
  private readonly reportCache = new Map<string, SafetyReport>();

  constructor(connection: Connection) {
    this.connection = connection;
    this.creators = new CreatorRegistry();
    this.creators.load();
  }

  async runChecks(
    state: TokenMarketState,
    token: {
      name: string;
      symbol: string;
      uri: string;
      bondingCurveKey?: string;
      initialBuyTokens: number;
    } | null,
  ): Promise<SafetyReport> {
    const cached = this.reportCache.get(state.mint);
    if (cached && Date.now() - cached.ranAt < config.safety.reportTtlMs) {
      return cached;
    }

    const results: SafetyCheckResult[] = [];

    // -- creator-not-blacklisted (always first) --------------------------------
    if (this.creators.isKnownRugger(state.creator)) {
      results.push({
        name: 'creator-not-blacklisted',
        status: 'fail',
        detail: `creator ${state.creator} previously rugged — HARD FAIL`,
        score: 0,
        weight: BLACKLIST_WEIGHT,
      });
    } else {
      results.push({
        name: 'creator-not-blacklisted',
        status: 'pass',
        detail: 'creator has no recorded rugs',
        score: BLACKLIST_WEIGHT,
        weight: BLACKLIST_WEIGHT,
      });
    }

    // Supply is an input to the holder and creator checks — resolve it first.
    let supply: number | null = null;
    try {
      const supplyInfo = await withTimeout(
        getTokenSupply(this.connection, state.mint),
        CHECK_TIMEOUT_MS,
        'token-supply',
      );
      supply = supplyInfo?.supply ?? null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`token supply lookup errored for ${state.mint}: ${reason}`);
    }

    const groups = await Promise.all([
      guard('mint-authorities', () => checkMintAuthorities(this.connection, state.mint)),
      guard('holder-distribution', () =>
        checkHolderDistribution(this.connection, state.mint, {
          bondingCurveKey: token?.bondingCurveKey,
          creator: state.creator,
          supply,
        }),
      ),
      guard('creator', () =>
        checkCreator(this.connection, state, {
          supply,
          initialBuyTokens: token?.initialBuyTokens ?? state.creatorTokens,
        }),
      ),
      token
        ? guard('metadata', () => checkMetadata(token.uri, token.name, token.symbol))
        : Promise.resolve<SafetyCheckResult[]>([
            {
              name: 'metadata',
              status: 'skip',
              detail: 'no token metadata available — metadata checks skipped',
              score: 0,
              weight: 0,
            },
          ]),
      guard('rugcheck', () => checkRugcheck(state.mint)),
    ]);
    for (const group of groups) results.push(...group);

    // -- aggregate --------------------------------------------------------------
    const hardChecks = new Set<string>(BASE_HARD_CHECKS);
    if (config.safety.requireSocials) hardChecks.add('has-socials');
    const hardFail = results.some((r) => r.status === 'fail' && hardChecks.has(r.name));

    const scored = results.filter((r) => r.weight > 0);
    const totalWeight = scored.reduce((sum, r) => sum + r.weight, 0);
    const totalScore = scored.reduce((sum, r) => sum + r.score, 0);
    const score = totalWeight > 0 ? Math.round((100 * totalScore) / totalWeight) : 0;

    const report: SafetyReport = {
      mint: state.mint,
      results,
      hardFail,
      score,
      ranAt: Date.now(),
    };
    this.reportCache.set(state.mint, report);

    if (hardFail) {
      const fails = results
        .filter((r) => r.status === 'fail' && hardChecks.has(r.name))
        .map((r) => r.name)
        .join(', ');
      log.bad(`HARD FAIL ${state.mint} score=${score} (${fails})`);
    } else {
      log.info(`safety ${state.mint} score=${score} hardFail=false`);
    }
    return report;
  }

  /** Record that a creator rugged and persist the registry. */
  markRugged(creator: string): void {
    this.creators.recordRug(creator);
    this.creators.save();
  }
}
