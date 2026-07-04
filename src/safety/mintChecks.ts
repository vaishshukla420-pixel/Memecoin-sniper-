/**
 * On-chain mint account checks: mint & freeze authority must be revoked.
 * An active mint authority can print supply into your bag; an active freeze
 * authority can freeze your token account (classic honeypot). Both are HARD fails.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import type { SafetyCheckResult } from '../types';
import { createLogger } from '../logger';

const log = createLogger('safety');

const AUTHORITY_WEIGHT = 10;

interface ParsedMintInfo {
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  supply?: string;
  decimals?: number;
}

/** Extract the SPL-mint parsed info from a getParsedAccountInfo response, or null. */
function extractParsedMintInfo(data: unknown): ParsedMintInfo | null {
  if (!data || typeof data !== 'object' || !('parsed' in data)) return null;
  const parsed = (data as { parsed?: { info?: ParsedMintInfo } }).parsed;
  if (!parsed || typeof parsed !== 'object' || !parsed.info) return null;
  return parsed.info;
}

function authorityResult(
  name: string,
  label: string,
  authority: string | null | undefined,
): SafetyCheckResult {
  const revoked = authority === null || authority === undefined;
  if (revoked) {
    return {
      name,
      status: 'pass',
      detail: `${label} authority is revoked (null)`,
      score: AUTHORITY_WEIGHT,
      weight: AUTHORITY_WEIGHT,
    };
  }
  return {
    name,
    status: 'fail',
    detail: `${label} authority is still active (${authority}) — HARD FAIL`,
    score: 0,
    weight: AUTHORITY_WEIGHT,
  };
}

function rpcErrorResult(name: string, label: string, reason: string): SafetyCheckResult {
  return {
    name,
    status: 'warn',
    detail: `could not verify ${label} authority (RPC error: ${reason})`,
    score: AUTHORITY_WEIGHT / 2,
    weight: AUTHORITY_WEIGHT,
  };
}

/**
 * Check that both mint authority and freeze authority have been revoked.
 * Returns exactly two results: 'mint-authority-revoked' and 'freeze-authority-revoked'.
 */
export async function checkMintAuthorities(
  connection: Connection,
  mint: string,
): Promise<SafetyCheckResult[]> {
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint));
    const parsed = extractParsedMintInfo(info.value?.data);
    if (!parsed) {
      throw new Error('mint account missing or not returned in parsed form');
    }
    return [
      authorityResult('mint-authority-revoked', 'mint', parsed.mintAuthority),
      authorityResult('freeze-authority-revoked', 'freeze', parsed.freezeAuthority),
    ];
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`mint authority check failed for ${mint}: ${reason}`);
    return [
      rpcErrorResult('mint-authority-revoked', 'mint', reason),
      rpcErrorResult('freeze-authority-revoked', 'freeze', reason),
    ];
  }
}

/**
 * Fetch total token supply as a UI amount (raw supply / 10^decimals).
 * Returns null on any RPC failure — callers must treat null as "unknown".
 */
export async function getTokenSupply(
  connection: Connection,
  mint: string,
): Promise<{ supply: number; decimals: number } | null> {
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint));
    const parsed = extractParsedMintInfo(info.value?.data);
    if (!parsed || parsed.supply === undefined || parsed.decimals === undefined) {
      throw new Error('mint account missing supply/decimals in parsed data');
    }
    const decimals = parsed.decimals;
    const supply = Number(parsed.supply) / 10 ** decimals;
    if (!Number.isFinite(supply)) throw new Error(`unparseable supply "${parsed.supply}"`);
    return { supply, decimals };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`getTokenSupply failed for ${mint}: ${reason}`);
    return null;
  }
}
