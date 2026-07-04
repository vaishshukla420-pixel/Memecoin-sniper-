/**
 * Creator-wallet checks and a persistent registry of creators we've seen
 * launch or rug. Serial ruggers reuse wallets more often than you'd think.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import type { SafetyCheckResult, TokenMarketState } from '../types';
import { config } from '../config';
import { createLogger } from '../logger';

const log = createLogger('safety');

const SKIN_WEIGHT = 10;
const BALANCE_WEIGHT = 5;
const DUMP_WEIGHT = 10;

/** Run all creator-wallet checks for a token. */
export async function checkCreator(
  connection: Connection,
  state: TokenMarketState,
  opts: { supply: number | null; initialBuyTokens: number },
): Promise<SafetyCheckResult[]> {
  const results: SafetyCheckResult[] = [];

  // -- creator-skin-in-game ---------------------------------------------------
  if (opts.supply === null || opts.supply <= 0) {
    results.push({
      name: 'creator-skin-in-game',
      status: 'skip',
      detail: 'total supply unknown — cannot compute creator buy percentage',
      score: 0,
      weight: 0,
    });
  } else {
    const buyPct = (opts.initialBuyTokens / opts.supply) * 100;
    const min = config.entries.creatorBuyMinPct;
    const max = config.entries.creatorBuyMaxPct;
    if (buyPct >= min && buyPct <= max) {
      results.push({
        name: 'creator-skin-in-game',
        status: 'pass',
        detail: `creator initial buy is ${buyPct.toFixed(2)}% of supply (healthy range ${min}%-${max}%)`,
        score: SKIN_WEIGHT,
        weight: SKIN_WEIGHT,
      });
    } else if (buyPct <= 0) {
      results.push({
        name: 'creator-skin-in-game',
        status: 'warn',
        detail: 'creator bought 0% of supply — no skin in the game',
        score: 0,
        weight: SKIN_WEIGHT,
      });
    } else if (buyPct > max) {
      results.push({
        name: 'creator-skin-in-game',
        status: 'warn',
        detail: `creator initial buy is ${buyPct.toFixed(2)}% of supply — above ${max}% max, dump risk`,
        score: 0,
        weight: SKIN_WEIGHT,
      });
    } else {
      results.push({
        name: 'creator-skin-in-game',
        status: 'warn',
        detail: `creator initial buy is ${buyPct.toFixed(2)}% of supply — below ${min}% min, weak skin in the game`,
        score: 0,
        weight: SKIN_WEIGHT,
      });
    }
  }

  // -- creator-balance --------------------------------------------------------
  try {
    const lamports = await connection.getBalance(new PublicKey(state.creator));
    const sol = lamports / LAMPORTS_PER_SOL;
    const minSol = config.safety.minCreatorBalanceSol;
    if (sol >= minSol) {
      results.push({
        name: 'creator-balance',
        status: 'pass',
        detail: `creator wallet holds ${sol.toFixed(3)} SOL (min ${minSol})`,
        score: BALANCE_WEIGHT,
        weight: BALANCE_WEIGHT,
      });
    } else {
      results.push({
        name: 'creator-balance',
        status: 'warn',
        detail: `creator wallet holds only ${sol.toFixed(4)} SOL — dust wallet — likely disposable rug wallet`,
        score: 0,
        weight: BALANCE_WEIGHT,
      });
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`creator balance check failed for ${state.creator}: ${reason}`);
    results.push({
      name: 'creator-balance',
      status: 'skip',
      detail: `could not fetch creator balance (RPC error: ${reason})`,
      score: 0,
      weight: 0,
    });
  }

  // -- creator-not-dumping ----------------------------------------------------
  if (state.creatorSold) {
    results.push({
      name: 'creator-not-dumping',
      status: 'fail',
      detail: 'creator has already sold tokens — HARD FAIL',
      score: 0,
      weight: DUMP_WEIGHT,
    });
  } else {
    results.push({
      name: 'creator-not-dumping',
      status: 'pass',
      detail: 'creator has not sold any tokens',
      score: DUMP_WEIGHT,
      weight: DUMP_WEIGHT,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// CreatorRegistry — creator wallet -> launch/rug history, persisted to JSON
// ---------------------------------------------------------------------------

interface CreatorRecord {
  launches: number;
  rugs: number;
}

export class CreatorRegistry {
  private records = new Map<string, CreatorRecord>();
  private readonly filePath = path.join(config.dataDir, 'creators.json');

  private getOrCreate(creator: string): CreatorRecord {
    let rec = this.records.get(creator);
    if (!rec) {
      rec = { launches: 0, rugs: 0 };
      this.records.set(creator, rec);
    }
    return rec;
  }

  recordLaunch(creator: string): void {
    this.getOrCreate(creator).launches += 1;
  }

  recordRug(creator: string): void {
    this.getOrCreate(creator).rugs += 1;
    log.warn(`creator ${creator} recorded as rugger (rugs=${this.records.get(creator)?.rugs})`);
  }

  isKnownRugger(creator: string): boolean {
    if (!config.safety.blacklistRuggedCreators) return false;
    const rec = this.records.get(creator);
    return rec !== undefined && rec.rugs >= 1;
  }

  /** Load persisted records synchronously; missing/corrupt file is fine. */
  load(): void {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const obj = JSON.parse(raw) as Record<string, CreatorRecord>;
      this.records = new Map(
        Object.entries(obj).filter(
          ([, v]) =>
            v !== null &&
            typeof v === 'object' &&
            typeof v.launches === 'number' &&
            typeof v.rugs === 'number',
        ),
      );
      log.debug(`creator registry loaded ${this.records.size} creators from ${this.filePath}`);
    } catch {
      // First run or unreadable file — start empty. Never throw.
    }
  }

  /** Persist records fire-and-forget; never throws. */
  save(): void {
    const snapshot = JSON.stringify(Object.fromEntries(this.records), null, 2);
    void fs.promises
      .mkdir(path.dirname(this.filePath), { recursive: true })
      .then(() => fs.promises.writeFile(this.filePath, snapshot, 'utf8'))
      .catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        log.warn(`creator registry save failed: ${reason}`);
      });
  }
}
