import { sha256 } from '../lib/security.js';

// This is the existing import, not a send authorization or a new owner epoch.
export const LEGACY_BATCH = 'soykufu-legacy-20261129-b9c7d3123fc0';
export const LEGACY_IG_USER_ID = '17841402028638204';
export type LegacyKind = 'initial' | 'material' | 'monthly';
export type LegacyDecision = {
  recommendation: 'hold' | 'already_done'; reasons: string[];
  observedSent: boolean; maySend: false; mayImport: false;
};
type Stored = { crm_id: string; source_row: number; payload_sha256: string; payload_json: string; may_send: number };
const hold = (...reasons: string[]): LegacyDecision => ({ recommendation: 'hold', reasons, observedSent: false, maySend: false, mayImport: false });

/** Positive receipts suppress repeats; absence never proves an unsent message.
 * Even a fully reviewed snapshot cannot create a transport/send grant here.
 */
export async function evaluateLegacyRecord(row: Stored, igsid: string, kind: LegacyKind, nowMs: number): Promise<LegacyDecision> {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !['initial', 'material', 'monthly'].includes(kind)) return hold('invalid_request');
  if (row.may_send !== 0 || !/^[a-f0-9]{64}$/.test(row.payload_sha256)
    || await sha256(row.payload_json) !== row.payload_sha256) return hold('source_integrity_unverified');
  let data: any;
  try { data = JSON.parse(row.payload_json); } catch { return hold('source_integrity_unverified'); }
  if (data.crmId !== row.crm_id || data.sourceRow !== row.source_row || data.identity?.igsid !== igsid
    || !Array.isArray(data.rawLegacyCells) || data.rawLegacyCells.length !== 22 || data.rawLegacyCells[21] !== row.crm_id
    || !Array.isArray(data.classifiedHolds) || !Array.isArray(data.initialReceipts)
    || !Array.isArray(data.approvedPdfReceipts) || !Array.isArray(data.monthlyReceipts)) return hold('source_identity_unverified');
  const month = new Date(nowMs + 9 * 3600000).toISOString().slice(0, 7);
  const receipts = kind === 'initial' ? data.initialReceipts : kind === 'material' ? data.approvedPdfReceipts : data.monthlyReceipts;
  const observedSent = receipts.some((r: any) => r.status === 'sent' && r.kind === kind
    && Number.isSafeInteger(r.at) && r.at >= 0 && r.at <= nowMs
    && (kind !== 'material' || r.materialKey === 'student16')
    && (kind !== 'monthly' || (r.month === month && new Date(r.at + 9 * 3600000).toISOString().slice(0, 7) === month)));
  const reasons: string[] = [];
  if (observedSent) reasons.push(kind === 'monthly' ? 'month_already_sent' : kind === 'material' ? 'material_already_sent' : 'initial_already_sent');
  for (const h of data.classifiedHolds) {
    // Preserve scope: career closure is not a global all-DM stop.
    if (typeof h?.scope !== 'string' || typeof h?.reason !== 'string') return hold('hold_scope_unverified');
    reasons.push('legacy_hold:' + h.scope);
  }
  if (!data.archivePath) reasons.push('archive_identity_link_unverified');
  if (data.historyReviewGrant !== true) reasons.push('history_review_required');
  reasons.push('send_authorization_not_granted');
  return { recommendation: observedSent ? 'already_done' : 'hold', reasons: [...new Set(reasons)], observedSent, maySend: false, mayImport: false };
}

export async function readLegacyDecision(db: D1Database, accountId: string, igsid: string, kind: LegacyKind, nowMs = Date.now()): Promise<LegacyDecision> {
  try {
    const rows = await db.prepare(`SELECT crm_id,source_row,payload_sha256,payload_json,may_send
      FROM recruitment_legacy_staging WHERE account_id=? AND batch_id=?
      AND json_extract(payload_json,'$.identity.igsid')=? LIMIT 2`).bind(accountId, LEGACY_BATCH, igsid).all<Stored>();
    if (rows.results.length !== 1) return hold('recipient_identity_unverified_or_conflicting');
    return await evaluateLegacyRecord(rows.results[0], igsid, kind, nowMs);
  } catch { return hold('legacy_history_unavailable'); }
}

/** Mandatory deny gate for this account until a separately reviewed admission
 * protocol exists. Importing or editing follower metadata cannot bypass it.
 * Other tenants keep their existing admission protocols.
 */
export async function assertLegacyRecruitmentReadiness(db: D1Database, accountId: string, igsid: string): Promise<void> {
  const account = await db.prepare('SELECT ig_user_id FROM ig_accounts WHERE id=?').bind(accountId).first<{ig_user_id: string}>();
  if (!account) throw Error('Recruitment account identity unavailable');
  if (account.ig_user_id !== LEGACY_IG_USER_ID) return;
  // No operation currently carries a reviewed initial/material/monthly purpose.
  // Reading this evidence is required; no result from this reader is sendable.
  const decision = await readLegacyDecision(db, accountId, igsid, 'material');
  throw Error('Legacy recruitment held: ' + decision.reasons.join(','));
}
