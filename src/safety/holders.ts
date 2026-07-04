/**
 * Holder-distribution checks via getTokenLargestAccounts.
 * Heavy concentration in a few wallets = coordinated dump waiting to happen.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import type { SafetyCheckResult } from '../types';
import { config } from '../config';
import { createLogger } from '../logger';

const log = createLogger('safety');

const TOP10_WEIGHT = 15;
const WHALE_WEIGHT = 5;
const WHALE_MAX_PCT = 10;

/**
 * Check the top-holder distribution for a mint.
 *
 * The single largest token account is excluded from concentration math: on
 * pump.fun pre-migration the bonding curve itself is always the largest
 * holder, and resolving the curve's associated token account from
 * opts.bondingCurveKey is not worth the extra RPC round-trips.
 */
export async function checkHolderDistribution(
  connection: Connection,
  mint: string,
  opts: { bondingCurveKey?: string; creator: string; supply: number | null },
): Promise<SafetyCheckResult[]> {
  try {
    const largest = await connection.getTokenLargestAccounts(new PublicKey(mint));
    const accounts = largest.value
      .map((a) => ({
        address: a.address.toBase58(),
        uiAmount: a.uiAmount ?? Number(a.amount) / 10 ** a.decimals,
      }))
      .sort((a, b) => b.uiAmount - a.uiAmount);

    if (opts.supply === null || opts.supply <= 0) {
      return [
        {
          name: 'top10-holders',
          status: 'warn',
          detail: 'total supply unknown — cannot compute holder concentration',
          score: TOP10_WEIGHT / 2,
          weight: TOP10_WEIGHT,
        },
      ];
    }
    const supply = opts.supply;

    // Exclude the single largest account (assumed bonding curve pre-migration).
    const curve = accounts[0];
    const nonCurve = accounts.slice(1);
    const curveNote = curve
      ? `excluded largest account ${curve.address} (${((curve.uiAmount / supply) * 100).toFixed(1)}% — assumed bonding curve${
          opts.bondingCurveKey ? `, curve key ${opts.bondingCurveKey}` : ''
        })`
      : 'no token accounts found';

    const top10 = nonCurve.slice(0, 10);
    const top10Pct = (top10.reduce((sum, a) => sum + a.uiAmount, 0) / supply) * 100;

    const maxPct = config.safety.maxTop10HolderPct;
    const results: SafetyCheckResult[] = [];

    if (top10Pct < maxPct) {
      results.push({
        name: 'top10-holders',
        status: 'pass',
        detail: `top 10 non-curve holders own ${top10Pct.toFixed(1)}% of supply (limit ${maxPct}%); ${curveNote}`,
        score: TOP10_WEIGHT,
        weight: TOP10_WEIGHT,
      });
    } else if (top10Pct < maxPct * 1.5) {
      results.push({
        name: 'top10-holders',
        status: 'warn',
        detail: `top 10 non-curve holders own ${top10Pct.toFixed(1)}% of supply — above the ${maxPct}% limit but under 1.5x; ${curveNote}`,
        score: TOP10_WEIGHT / 2,
        weight: TOP10_WEIGHT,
      });
    } else {
      results.push({
        name: 'top10-holders',
        status: 'fail',
        detail: `top 10 non-curve holders own ${top10Pct.toFixed(1)}% of supply — far above the ${maxPct}% limit (soft fail); ${curveNote}`,
        score: 0,
        weight: TOP10_WEIGHT,
      });
    }

    const whales = nonCurve.filter((a) => (a.uiAmount / supply) * 100 > WHALE_MAX_PCT);
    if (whales.length > 0) {
      const biggest = whales[0];
      results.push({
        name: 'single-whale',
        status: 'warn',
        detail: `${whales.length} non-curve holder(s) above ${WHALE_MAX_PCT}% of supply — largest is ${biggest.address} at ${((biggest.uiAmount / supply) * 100).toFixed(1)}%`,
        score: 0,
        weight: WHALE_WEIGHT,
      });
    } else {
      results.push({
        name: 'single-whale',
        status: 'pass',
        detail: `no single non-curve holder above ${WHALE_MAX_PCT}% of supply`,
        score: WHALE_WEIGHT,
        weight: WHALE_WEIGHT,
      });
    }

    return results;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`holder distribution check failed for ${mint}: ${reason}`);
    return [
      {
        name: 'top10-holders',
        status: 'warn',
        detail: `could not fetch largest token accounts (RPC error: ${reason})`,
        score: TOP10_WEIGHT / 2,
        weight: TOP10_WEIGHT,
      },
    ];
  }
}
