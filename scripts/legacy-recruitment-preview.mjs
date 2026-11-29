import { auditLegacyStudentLedger, LEGACY_STUDENT_HEADERS } from './legacy-student-ledger-audit.mjs';
import { createHash } from 'node:crypto';

// Preparation only. This module has no transport, persistence or send grant.
// Reviewed facts are assertions for a preview, never authenticated admission.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = ['initial', 'material', 'monthly', 'followup', 'question', 'visit', 'interview'];
const SCOPES = ['all_dm', 'new_graduate', 'student_crm', 'recipient', 'identity'];
const COMMON = ['id', 'crmId', 'type', 'at', 'sourceRef'];
const EXTRA = {
  identity: ['igsid', 'personKey'], history_review: ['rowFingerprint'], nonstudent: [],
  initial_scope: ['followedAt'], info_reply: ['promisedMaterialKey', 'knownFields'],
  delivery: ['kind', 'status', 'materialKey', 'month'],
  hold: ['holdKey', 'scope'], hold_correction: ['holdKey'],
};
const invalid = () => { throw new Error('Legacy preview requires reconciliation'); };
const text = (x, max = 512) => typeof x === 'string' && x.length > 0 && x.length <= max && x === x.trim();
const clock = x => Number.isSafeInteger(x) && x >= 0 && x <= 8640000000000000;
const monthAt = t => new Date(t + 9 * 3600000).toISOString().slice(0, 7);
const month = x => typeof x === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(x);
const asRows = (x, width, max = 500) => {
  if (!Array.isArray(x) || x.length > max || x.some(r => !Array.isArray(r) || r.length > width || r.some(v => v !== null && typeof v !== 'string'))) invalid();
  return x.map(r => Array.from({ length: width }, (_, i) => r[i] ?? ''));
};
export const legacyRowFingerprint = row => createHash('sha256').update(JSON.stringify(Array.from({ length: 22 }, (_, i) => row[i] ?? ''))).digest('hex');
function uniqueFacts(facts, rows, asOf) {
  if (!Array.isArray(facts) || facts.length > 10000) invalid();
  const seen = new Map();
  for (const f of facts) {
    if (!f || typeof f !== 'object' || !Object.hasOwn(EXTRA, f.type)
      || Object.keys(f).some(k => ![...COMMON, ...EXTRA[f.type]].includes(k))
      || !text(f.id) || !UUID.test(f.crmId) || !rows.has(f.crmId) || !clock(f.at) || f.at > asOf || !text(f.sourceRef, 2048)) invalid();
    if (f.type === 'identity' && (!/^[0-9]{5,32}$/.test(f.igsid) || !text(f.personKey))) invalid();
    if (f.type === 'history_review' && !/^[0-9a-f]{64}$/.test(f.rowFingerprint)) invalid();
    if (f.type === 'initial_scope' && (!clock(f.followedAt) || f.followedAt > f.at)) invalid();
    if (f.type === 'info_reply' && (!text(f.promisedMaterialKey) || !Array.isArray(f.knownFields)
      || f.knownFields.some(k => !['name', 'school', 'grade'].includes(k)) || new Set(f.knownFields).size !== f.knownFields.length)) invalid();
    if (f.type === 'delivery') {
      if (!['initial', 'material', 'monthly', 'followup'].includes(f.kind) || !['sent', 'uncertain'].includes(f.status)) invalid();
      if (f.kind === 'material' ? !text(f.materialKey) || f.month !== undefined : f.materialKey !== undefined) invalid();
      if (f.kind === 'monthly' ? !month(f.month) || f.month !== monthAt(f.at) : f.month !== undefined) invalid();
    }
    if (f.type === 'hold' && (!text(f.holdKey) || !SCOPES.includes(f.scope))) invalid();
    if (f.type === 'hold_correction' && !text(f.holdKey)) invalid();
    // Reordered object properties do not create a distinct receipt.
    const signature = JSON.stringify(Object.fromEntries(Object.keys(f).sort().map(k => [k, f[k]])));
    if (seen.has(f.id) && seen.get(f.id).signature !== signature) invalid();
    seen.set(f.id, { signature, fact: f });
  }
  return [...seen.values()].map(x => x.fact);
}
function activeHolds(facts) {
  return facts.filter(f => f.type === 'hold').filter(h => !facts.some(c => c.type === 'hold_correction'
    && c.crmId === h.crmId && c.holdKey === h.holdKey && c.at > h.at));
}
function gradeGroup(row, annual, asOf) {
  const today = new Date(asOf + 9 * 3600000);
  const academicYear = today.getUTCFullYear() - (today.getUTCMonth() < 3 ? 1 : 0);
  if (!annual || row[4] !== annual[7] || annual[6] !== String(academicYear)) return 'unverified';
  const grade = row[4].normalize('NFKC'), course = annual[4].normalize('NFKC');
  if (/^高校2年/.test(grade) || (/^2年/.test(grade) && /高校|高等/.test(course))) return 'relationship';
  if (/^1年(?:$|[（(])/.test(grade)) return 'relationship';
  if (/^2年(?:$|[（(])/.test(grade) && /専門|短大/.test(course) && !/未確認|不明/.test(course)) return 'professional_second_year';
  return 'unverified';
}
function runtimeHolds(runtime, request, asOf) {
  if (!runtime || typeof runtime !== 'object') return ['runtime_unverified'];
  const reasons = [];
  if (runtime.paused !== false) reasons.push('outbound_paused_or_unverified');
  if (runtime.preparationLocked !== false) reasons.push('preparation_locked_or_unverified');
  if (runtime.owner !== 'harness') reasons.push('owner_unverified_or_legacy');
  const hour = new Date(asOf + 9 * 3600000).getUTCHours();
  if (hour < 8 || hour >= 21) reasons.push('outside_delivery_window');
  if (runtime.sharedLedgerVerified !== true || !Array.isArray(runtime.recentOutboundTimes)
    || runtime.recentOutboundTimes.some(t => !clock(t) || t > asOf)) reasons.push('shared_ledger_unverified');
  else if (runtime.recentOutboundTimes.filter(t => t > asOf - 3600000).length >= 10) reasons.push('rolling_hour_limit');
  // Never derive an inbound window from the legacy J or S columns.
  if (!clock(request.lastInboundAt) || request.lastInboundAt > asOf || asOf - request.lastInboundAt >= 86400000) reasons.push('inbound_window_unverified_or_closed');
  return reasons;
}

/** Joins legacy rows, annual state and separately reviewed evidence in memory.
 * Recommendations are advisory; even a complete candidate is never sendable.
 * Raw notes are not parsed into identity, completed delivery or stop releases.
 */
export function previewLegacyRecruitment(input) {
  const { headers, asOf, runtime } = input ?? {};
  if (!clock(asOf) || asOf > 8640000000000000 - 9 * 3600000 || !Array.isArray(headers)
    || headers.length !== 22 || headers.some((h, i) => h !== [...LEGACY_STUDENT_HEADERS, 'CRM管理ID'][i])) invalid();
  const rows = asRows(input.rows, 22), annualRows = asRows(input.annualRows, 11);
  if (!rows.length) invalid();
  const byId = new Map(), annual = new Map();
  for (const row of rows) { if (!UUID.test(row[21]) || byId.has(row[21])) invalid(); byId.set(row[21], row); }
  for (const row of annualRows) { if (!UUID.test(row[0]) || annual.has(row[0]) || !byId.has(row[0])) invalid(); annual.set(row[0], row); }
  const audit = auditLegacyStudentLedger({ headers: headers.slice(0, 21), firstRow: 5, lastRow: rows.length + 4, asOf,
    entries: rows.map((r, i) => ({ sourceRow: i + 5, rowNo: r[0], instagram: r[1], status: r[8], lastContact: r[9], visit: r[13], interview: r[14], offer: r[15], dmStop: r[20] })) });
  const facts = uniqueFacts(input.evidence ?? [], byId, asOf);
  const identities = facts.filter(f => f.type === 'identity');
  // A scope or target typo must never silently turn a correction into a release.
  const holds = facts.filter(f => f.type === 'hold');
  for (const h of holds) if (holds.some(x => x.holdKey === h.holdKey && x.crmId === h.crmId && x.scope !== h.scope)) invalid();
  for (const c of facts.filter(f => f.type === 'hold_correction')) {
    if (!holds.some(h => h.holdKey === c.holdKey && h.crmId === c.crmId && h.at < c.at)) invalid();
  }
  const identityFor = id => {
    const own = identities.filter(f => f.crmId === id);
    if (!own.length) return null;
    if (own.some(f => f.personKey !== own[0].personKey || f.igsid !== own[0].igsid)) return null;
    if (identities.some(f => f.igsid === own[0].igsid && f.personKey !== own[0].personKey)) return null;
    if (identities.filter(f => f.personKey === own[0].personKey).some(f => identities.some(x => x.crmId === f.crmId && (x.igsid !== f.igsid || x.personKey !== f.personKey)))) return null;
    return own[0];
  };
  if (!Array.isArray(input.requests) || input.requests.length > 1000) invalid();
  const seenRequests = new Map();
  const requests = [];
  for (const r of input.requests) {
    if (!r || typeof r !== 'object' || Object.keys(r).some(k => !['id', 'crmId', 'kind', 'materialKey', 'month', 'lastInboundAt'].includes(k))
      || !text(r.id) || !byId.has(r.crmId) || !KINDS.includes(r.kind)
      || (r.kind === 'material' ? !text(r.materialKey) : r.materialKey !== undefined)
      || (r.kind === 'monthly' ? !month(r.month) || r.month !== monthAt(asOf) : r.month !== undefined)) invalid();
    const sig = JSON.stringify(Object.fromEntries(Object.keys(r).sort().map(k => [k, r[k]])));
    if (seenRequests.has(r.id)) { if (seenRequests.get(r.id) !== sig) invalid(); continue; }
    seenRequests.set(r.id, sig); requests.push(r);
  }
  const catalog = input.materials ?? [];
  if (!Array.isArray(catalog) || catalog.length > 50) invalid();
  const materialKeys = new Set();
  for (const m of catalog) {
    if (!m || !text(m.key, 64) || !/^[a-z][a-z0-9_-]{1,63}$/.test(m.key) || /^m\d+$/i.test(m.key) || materialKeys.has(m.key) || !text(m.url, 2048) || !text(m.version) || !text(m.sourceRef, 2048) || m.reviewed !== true) invalid();
    let u; try { u = new URL(m.url); } catch { invalid(); }
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) invalid();
    materialKeys.add(m.key);
  }
  const decisions = requests.map(request => {
    const row = byId.get(request.crmId), identity = identityFor(request.crmId);
    const ownFacts = facts.filter(f => f.crmId === request.crmId);
    const relatedIds = identity ? new Set(identities.filter(i => i.personKey === identity.personKey).map(i => i.crmId)) : new Set([request.crmId]);
    const history = facts.filter(f => relatedIds.has(f.crmId));
    const active = activeHolds(history);
    const blockedByRuntime = runtimeHolds(runtime, request, asOf);
    const result = (recommendation, reason, extra = {}) => ({ requestId: request.id, sourceRow: rows.indexOf(row) + 5,
      recommendation, reason, blockedByRuntime, maySend: false, mayImport: false, ...extra });
    // A new question may be queued for a human while all suppression persists.
    if (['question', 'visit', 'interview'].includes(request.kind)) return result('human_handoff', 'new_inbound_requires_human', { owner: 'ishibashi', preserveSuppression: true, notificationSent: false });
    if (!identity) return result('hold', 'identity_unverified_or_conflicting');
    if (active.some(h => ['all_dm', 'recipient', 'identity'].includes(h.scope))) return result('hold', 'active_suppression');
    if (history.some(f => f.type === 'delivery' && f.status === 'uncertain')) return result('hold', 'delivery_reconciliation_required');
    // Completeness is explicitly reviewed per alias; a sibling review is not enough.
    if ([...relatedIds].some(id => !history.some(f => f.crmId === id && f.type === 'history_review' && f.rowFingerprint === legacyRowFingerprint(byId.get(id))))) return result('hold', 'history_review_required');
    if ((ownFacts.some(f => f.type === 'nonstudent') && request.kind !== 'initial') || active.some(h => h.scope === 'student_crm')) return result('not_applicable', 'outside_student_crm');
    if (active.some(h => h.scope === 'new_graduate')) return result('hold', 'new_graduate_solicitation_closed');
    const deliveries = history.filter(f => f.type === 'delivery' && f.status === 'sent');
    const sent = kind => deliveries.filter(f => f.kind === kind);
    if (request.kind === 'initial') {
      if (sent('initial').length) return result('already_done', 'initial_already_sent');
      if (!ownFacts.some(f => f.type === 'initial_scope' && f.followedAt >= Date.parse('2026-10-21T06:39:00Z'))) return result('hold', 'initial_scope_unverified');
      return result('candidate', 'approved_initial_copy_review', { transportVerified: false });
    }
    if (request.kind === 'material') {
      if (sent('material').some(f => f.materialKey === request.materialKey)) return result('already_done', 'material_already_sent');
      const m = catalog.find(x => x.key === request.materialKey);
      // M001/M002/M003 are ambiguous old labels, never logical content keys.
      if (!m || /^M\d+(?:$|[\s：:])/i.test(request.materialKey)) return result('hold', 'material_mapping_unverified');
      if (m.key === 'student16' && !/^https:\/\/drive\.google\.com\/file\/d\/19ayfzqPC5qeWDimchS74iE3D-qgemO-v\/view(?:\?[^#]*)?$/.test(m.url)) return result('hold', 'material_mapping_unverified');
      const replies = ownFacts.filter(f => f.type === 'info_reply' && f.promisedMaterialKey === m.key);
      if (!replies.some(f => ['name', 'school', 'grade'].every(k => f.knownFields.includes(k)))) return result('hold', 'promised_information_unverified');
      return result('candidate', 'promised_material_review', { materialKey: m.key, materialVersion: m.version });
    }
    if (request.kind === 'monthly') {
      if (sent('monthly').some(f => f.month === request.month)) return result('already_done', 'month_already_sent');
      if (sent('initial').length && !ownFacts.some(f => f.type === 'info_reply')) return result('hold', 'no_initial_reply_followup');
      const group = gradeGroup(row, annual.get(request.crmId), asOf);
      if (group === 'professional_second_year') return result('hold', 'do_not_repeat_career_question');
      if (group === 'unverified') return result('hold', 'grade_or_course_review_required');
      return result('candidate', 'individual_monthly_content_review', { month: request.month, transportVerified: false });
    }
    if (request.kind === 'followup') {
      if (sent('initial').length && !ownFacts.some(f => f.type === 'info_reply')) return result('hold', 'no_initial_reply_followup');
      if (sent('followup').length) return result('already_done', 'followup_limit_reached');
      return result('hold', 'new_information_and_necessity_review_required');
    }
    return result('hold', 'unsupported_action');
  });
  // Different request IDs or confirmed aliases do not create two candidates.
  const candidates = new Set();
  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i], r = requests[i];
    if (d.recommendation !== 'candidate') continue;
    const key = JSON.stringify([identityFor(r.crmId)?.personKey, r.kind, r.materialKey ?? null, r.month ?? null]);
    if (candidates.has(key)) { d.recommendation = 'hold'; d.reason = 'duplicate_candidate_in_preview'; }
    candidates.add(key);
  }
  const counts = key => decisions.reduce((out, d) => { out[d[key]] = (out[d[key]] ?? 0) + 1; return out; }, {});
  return { mode: 'legacy_recruitment_preview_only', maySend: false, mayImport: false, mayChangeOwner: false,
    annualUpdateOwner: 'existing_gas', mutations: [], sourceAudit: audit,
    summary: { records: rows.length, annualRecords: annual.size, requests: decisions.length, recommendations: counts('recommendation'), reasons: counts('reason') }, decisions };
}
