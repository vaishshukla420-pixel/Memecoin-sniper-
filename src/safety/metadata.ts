/**
 * Off-chain metadata checks: socials, image, and name/symbol blacklist.
 * Serious launches at least fill in their metadata; lazy rugs rarely do.
 */
import type { SafetyCheckResult } from '../types';
import { config } from '../config';
import { createLogger } from '../logger';

const log = createLogger('safety');

const SOCIALS_WEIGHT = 10;
const IMAGE_WEIGHT = 3;
const BLACKLIST_WEIGHT = 5;
const FETCH_TIMEOUT_MS = 5000;

interface TokenMetadata {
  image?: unknown;
  twitter?: unknown;
  telegram?: unknown;
  website?: unknown;
  extensions?: {
    twitter?: unknown;
    telegram?: unknown;
    website?: unknown;
  };
}

/** Rewrite ipfs:// URIs to a public HTTPS gateway. */
function resolveUri(uri: string): string {
  if (uri.startsWith('ipfs://')) {
    return `https://ipfs.io/ipfs/${uri.slice('ipfs://'.length)}`;
  }
  return uri;
}

function isNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

async function fetchMetadata(uri: string): Promise<TokenMetadata> {
  const url = resolveUri(uri);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    const json: unknown = await res.json();
    if (!json || typeof json !== 'object') throw new Error('metadata is not a JSON object');
    return json as TokenMetadata;
  } finally {
    clearTimeout(timer);
  }
}

/** Run metadata checks: has-socials, has-image, name-blacklist. */
export async function checkMetadata(
  uri: string,
  name: string,
  symbol: string,
): Promise<SafetyCheckResult[]> {
  const results: SafetyCheckResult[] = [];

  let meta: TokenMetadata | null = null;
  let fetchError: string | null = null;
  try {
    meta = await fetchMetadata(uri);
  } catch (err) {
    fetchError = err instanceof Error ? err.message : String(err);
    log.warn(`metadata fetch failed for ${uri}: ${fetchError}`);
  }

  // -- has-socials ------------------------------------------------------------
  if (meta === null) {
    results.push({
      name: 'has-socials',
      status: 'warn',
      detail: `could not fetch metadata (${fetchError ?? 'unknown error'}) — socials unverified`,
      score: SOCIALS_WEIGHT / 2,
      weight: SOCIALS_WEIGHT,
    });
  } else {
    const ext = meta.extensions ?? {};
    const socials: string[] = [];
    if (isNonEmptyString(meta.twitter) || isNonEmptyString(ext.twitter)) socials.push('twitter');
    if (isNonEmptyString(meta.telegram) || isNonEmptyString(ext.telegram)) socials.push('telegram');
    if (isNonEmptyString(meta.website) || isNonEmptyString(ext.website)) socials.push('website');
    if (socials.length > 0) {
      results.push({
        name: 'has-socials',
        status: 'pass',
        detail: `socials present: ${socials.join(', ')}`,
        score: SOCIALS_WEIGHT,
        weight: SOCIALS_WEIGHT,
      });
    } else {
      results.push({
        name: 'has-socials',
        status: config.safety.requireSocials ? 'fail' : 'warn',
        detail: config.safety.requireSocials
          ? 'no twitter/telegram/website in metadata — socials required'
          : 'no twitter/telegram/website in metadata',
        score: 0,
        weight: SOCIALS_WEIGHT,
      });
    }
  }

  // -- has-image --------------------------------------------------------------
  if (meta !== null && isNonEmptyString(meta.image)) {
    results.push({
      name: 'has-image',
      status: 'pass',
      detail: 'metadata has an image',
      score: IMAGE_WEIGHT,
      weight: IMAGE_WEIGHT,
    });
  } else {
    results.push({
      name: 'has-image',
      status: 'warn',
      detail: meta === null ? 'metadata unavailable — image unverified' : 'metadata has no image',
      score: 0,
      weight: IMAGE_WEIGHT,
    });
  }

  // -- name-blacklist -----------------------------------------------------------
  const haystack = `${name} ${symbol}`.toLowerCase();
  const terms = config.safety.nameBlacklist
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  const hit = terms.find((t) => haystack.includes(t));
  if (hit !== undefined) {
    results.push({
      name: 'name-blacklist',
      status: 'fail',
      detail: `name/symbol "${name}/${symbol}" matches blacklisted term "${hit}" — HARD FAIL`,
      score: 0,
      weight: BLACKLIST_WEIGHT,
    });
  } else {
    results.push({
      name: 'name-blacklist',
      status: 'pass',
      detail: 'name/symbol clean of blacklisted terms',
      score: BLACKLIST_WEIGHT,
      weight: BLACKLIST_WEIGHT,
    });
  }

  return results;
}
