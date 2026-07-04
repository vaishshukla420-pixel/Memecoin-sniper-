/**
 * External rugcheck.xyz report — a soft, best-effort signal.
 * Brand-new tokens are frequently not indexed yet, so unavailability must
 * NEVER block trading; only an indexed report with hard risks can hard-fail.
 */
import type { SafetyCheckResult } from '../types';
import { config } from '../config';
import { createLogger } from '../logger';

const log = createLogger('safety');

const REPORT_WEIGHT = 12;
const HARD_RISK_WEIGHT = 8;
const FETCH_TIMEOUT_MS = 6000;

interface RugcheckRisk {
  name?: string;
  description?: string;
  level?: string; // 'danger' | 'warn' | 'info'
  score?: number;
}

interface RugcheckSummary {
  score?: number; // LOWER is better: ~0 good, 1000+ terrible
  risks?: RugcheckRisk[];
}

function skipResult(detail: string): SafetyCheckResult {
  return { name: 'rugcheck', status: 'skip', detail, score: 0, weight: 0 };
}

/** Query rugcheck.xyz for a report summary and convert it into check results. */
export async function checkRugcheck(mint: string): Promise<SafetyCheckResult[]> {
  if (!config.safety.useRugcheck) {
    return [skipResult('rugcheck disabled by config (USE_RUGCHECK=false)')];
  }

  let summary: RugcheckSummary;
  const url = `${config.rugcheckBaseUrl}/tokens/${mint}/report/summary`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (res.status === 404) {
      return [skipResult('token not indexed by rugcheck yet (404) — not blocking')];
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json: unknown = await res.json();
    if (!json || typeof json !== 'object') throw new Error('response is not a JSON object');
    summary = json as RugcheckSummary;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`rugcheck fetch failed for ${mint}: ${reason}`);
    return [skipResult(`rugcheck unavailable (${reason}) — not blocking`)];
  } finally {
    clearTimeout(timer);
  }

  const results: SafetyCheckResult[] = [];
  const rawScore = typeof summary.score === 'number' ? summary.score : 0;
  const risks = Array.isArray(summary.risks) ? summary.risks : [];

  // -- rugcheck-report ----------------------------------------------------------
  const normalized = Math.max(0, 1 - rawScore / 1000);
  const status = rawScore <= 100 ? 'pass' : rawScore <= 400 ? 'warn' : 'fail';
  results.push({
    name: 'rugcheck-report',
    status,
    detail: `rugcheck score ${rawScore} (lower is better), ${risks.length} risk(s) reported${
      status === 'fail' ? ' — soft fail' : ''
    }`,
    score: Math.round(normalized * REPORT_WEIGHT * 100) / 100,
    weight: REPORT_WEIGHT,
  });

  // -- rugcheck-hard-risks --------------------------------------------------------
  const hardTerms = config.safety.rugcheckHardRisks
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  const hardHits = risks.filter(
    (r) =>
      r.level === 'danger' &&
      typeof r.name === 'string' &&
      hardTerms.some((t) => (r.name as string).toLowerCase().includes(t)),
  );
  if (hardHits.length > 0) {
    results.push({
      name: 'rugcheck-hard-risks',
      status: 'fail',
      detail: `rugcheck danger risks match hard list: ${hardHits
        .map((r) => r.name)
        .join(', ')} — HARD FAIL`,
      score: 0,
      weight: HARD_RISK_WEIGHT,
    });
  } else {
    results.push({
      name: 'rugcheck-hard-risks',
      status: 'pass',
      detail: 'no danger-level risks matching the hard-risk list',
      score: HARD_RISK_WEIGHT,
      weight: HARD_RISK_WEIGHT,
    });
  }

  return results;
}
