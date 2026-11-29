import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { LEGACY_STUDENT_HEADERS } from './legacy-student-ledger-audit.mjs';
import { legacyRowFingerprint, previewLegacyRecruitment as preview } from './legacy-recruitment-preview.mjs';

const NOW = Date.parse('2026-11-28T03:00:00Z');
const IDS = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
const URL16 = 'https://drive.google.com/file/d/19ayfzqPC5qeWDimchS74iE3D-qgemO-v/view';
function fixture() {
  const row = Array(22).fill('');
  [row[0], row[1], row[2], row[3], row[4], row[21]] = ['1', 'https://www.instagram.com/fixture_student/', '架空の学生', '架空の学校', '1年', IDS[0]];
  const s = { headers: [...LEGACY_STUDENT_HEADERS, 'CRM管理ID'], rows: [row], annualRows: [[IDS[0], row[1], '2026', '1年', '専門2年制', '通常', '2026', '1年']],
    asOf: NOW, evidence: [], requests: [], materials: [{ key: 'student16', url: URL16, version: 'approved16', sourceRef: 'fixture:approved-material', reviewed: true }],
    runtime: { paused: false, preparationLocked: false, owner: 'harness', sharedLedgerVerified: true, recentOutboundTimes: [] } };
  let seq = 0;
  const fact = (type, extra = {}, crmId = IDS[0], at = NOW - 1000) => { const f = { id: `fixture-${++seq}`, crmId, type, at, sourceRef: 'fixture:reviewed', ...extra }; s.evidence.push(f); return f; };
  const review = (crmId = IDS[0]) => fact('history_review', { rowFingerprint: legacyRowFingerprint(s.rows.find(r => r[21] === crmId)) }, crmId);
  const request = (kind = 'material', extra = {}, crmId = IDS[0]) => { const r = { id: `request-${++seq}`, crmId, kind, lastInboundAt: NOW - 1000, ...(kind === 'material' ? { materialKey: 'student16' } : {}), ...(kind === 'monthly' ? { month: '2026-11' } : {}), ...extra }; s.requests.push(r); return r; };
  const refresh = () => { s.evidence = s.evidence.filter(f => f.type !== 'history_review'); for (const r of s.rows) review(r[21]); };
  fact('identity', { igsid: '12345000001', personKey: 'fixture-person' });
  fact('info_reply', { promisedMaterialKey: 'student16', knownFields: ['name', 'school', 'grade'] });
  review();
  return { s, fact, review, request, refresh, run: () => preview(s).decisions[0] };
}
const reason = (f, expected) => assert.equal(f.run().reason, expected);

test('A unverified aliases and thread URLs never become authenticated identities', () => {
  const f = fixture(); f.s.rows[0][1] = 'https://www.instagram.com/direct/t/123456789/';
  f.s.evidence = f.s.evidence.filter(e => e.type !== 'identity'); f.refresh(); f.request();
  reason(f, 'identity_unverified_or_conflicting'); assert.equal(preview(f.s).sourceAudit.counts.directThreadLinks, 1);
});
test('B an initial receipt prevents resending; an unanswered initial does not become a follow-up', () => {
  const f = fixture(); f.fact('delivery', { kind: 'initial', status: 'sent' }); f.request('initial'); reason(f, 'initial_already_sent');
  f.s.evidence = f.s.evidence.filter(e => e.type !== 'info_reply'); f.s.requests = []; f.request('followup'); reason(f, 'no_initial_reply_followup');
});
test('C a reviewed reply to a promised PDF requires no additional explicit request word', () => {
  const f = fixture(); f.request(); reason(f, 'promised_material_review');
  assert.equal(f.run().recommendation, 'candidate'); assert.equal(f.run().maySend, false);
});
test('D a manual PDF receipt on a confirmed alias prevents another delivery', () => {
  const f = fixture(); const row = [...f.s.rows[0]]; row[21] = IDS[1]; row[1] = 'https://www.instagram.com/fixture_alias/'; f.s.rows.push(row);
  f.fact('identity', { igsid: '12345000002', personKey: 'fixture-person' }, IDS[1]);
  f.fact('delivery', { kind: 'material', status: 'sent', materialKey: 'student16' }, IDS[1]); f.refresh(); f.request(); reason(f, 'material_already_sent');
});
test('E a PDF receipt is not a monthly receipt', () => {
  const f = fixture(); f.fact('delivery', { kind: 'material', status: 'sent', materialKey: 'student16' }); f.request('monthly'); reason(f, 'individual_monthly_content_review');
});
test('F a monthly receipt and pending preview are deduplicated across confirmed aliases', () => {
  const f = fixture(); const row = [...f.s.rows[0]]; row[21] = IDS[1]; row[1] = 'https://www.instagram.com/fixture_alias/'; f.s.rows.push(row);
  f.s.annualRows.push([IDS[1], row[1], '2026', '1年', '専門2年制', '通常', '2026', '1年']);
  f.fact('identity', { igsid: '12345000002', personKey: 'fixture-person' }, IDS[1]);
  f.fact('info_reply', { promisedMaterialKey: 'student16', knownFields: ['name', 'school', 'grade'] }, IDS[1]); f.refresh();
  f.fact('delivery', { kind: 'monthly', status: 'sent', month: '2026-11' }, IDS[1]); f.request('monthly'); reason(f, 'month_already_sent');
  f.s.evidence = f.s.evidence.filter(e => e.type !== 'delivery'); f.request('monthly', {}, IDS[1]);
  assert.deepEqual(preview(f.s).decisions.map(d => d.recommendation), ['candidate', 'hold']);
});
test('G a vocational second-year and a high-school second-year have distinct plans', () => {
  const f = fixture(); f.s.rows[0][4] = '2年'; f.s.annualRows[0][7] = '2年'; f.refresh(); f.request('monthly'); reason(f, 'do_not_repeat_career_question');
  f.s.rows[0][4] = '高校2年'; f.s.annualRows[0][7] = '高校2年'; f.s.annualRows[0][4] = '高校3年制'; f.refresh(); reason(f, 'individual_monthly_content_review');
});
test('H new-graduate closure does not manufacture an all-DM stop or prevent human review', () => {
  const f = fixture(); f.fact('hold', { holdKey: 'job-decided', scope: 'new_graduate' }); f.request('monthly'); reason(f, 'new_graduate_solicitation_closed');
  f.s.requests = []; f.request('question'); reason(f, 'new_inbound_requires_human'); assert.equal(f.run().preserveSuppression, true);
});
test('I correction releases only its exact older reason, preserving independent stops', () => {
  const f = fixture(); f.fact('hold', { holdKey: 'old-warning', scope: 'recipient' }, IDS[0], NOW - 5000);
  f.fact('hold_correction', { holdKey: 'old-warning' }); f.fact('hold', { holdKey: 'person-stop', scope: 'all_dm' }); f.request(); reason(f, 'active_suppression');
  f.s.evidence = f.s.evidence.filter(e => e.holdKey !== 'person-stop'); reason(f, 'promised_material_review');
});
test('J old material labels and a wrong fixed PDF URL cannot choose a document', () => {
  const f = fixture(); f.s.rows[0][11] = 'M001：１６のこと'; f.refresh(); f.request('material', { materialKey: 'M001' }); reason(f, 'material_mapping_unverified');
  f.s.requests[0].materialKey = 'student16'; f.s.materials[0].url = 'https://example.invalid/other.pdf'; reason(f, 'material_mapping_unverified');
});
test('K raw old conflicts cannot roll back a later reviewed delivery, and raw notes cannot grant one', () => {
  const f = fixture(); f.s.rows[0][12] = '古い氏名相違・未送付。その後、手動送付完了。'; f.refresh();
  f.fact('delivery', { kind: 'material', status: 'sent', materialKey: 'student16' }); f.request(); reason(f, 'material_already_sent');
  f.s.evidence = f.s.evidence.filter(e => e.type !== 'delivery' && e.type !== 'history_review'); reason(f, 'history_review_required');
});
test('L pause, lock, time, shared quota, owner and inbound uncertainty never grant sending', () => {
  for (const patch of [{ paused: true }, { paused: 'false' }, { preparationLocked: true }, { owner: 'legacy' }, { sharedLedgerVerified: false }, { recentOutboundTimes: Array(10).fill(NOW - 1) }, { recentOutboundTimes: [NOW + 1] }]) {
    const f = fixture(); Object.assign(f.s.runtime, patch); f.request(); const d = f.run(); assert.ok(d.blockedByRuntime.length); assert.equal(d.maySend, false);
  }
  const f = fixture(); f.s.asOf = Date.parse('2026-11-28T12:00:00Z'); f.request(); assert.ok(f.run().blockedByRuntime.includes('outside_delivery_window'));
  delete f.s.requests[0].lastInboundAt; assert.ok(f.run().blockedByRuntime.includes('inbound_window_unverified_or_closed'));
});
test('M uncertain outcomes cannot be cleared by an unrelated correction or later receipt', () => {
  const f = fixture(); f.fact('delivery', { kind: 'material', status: 'uncertain', materialKey: 'student16' });
  f.fact('delivery', { kind: 'material', status: 'sent', materialKey: 'student16' }); f.request(); reason(f, 'delivery_reconciliation_required');
});
test('N replaying the same facts/request does not produce duplicate recommendations', () => {
  const f = fixture(); f.request(); f.s.requests.push({ ...f.s.requests[0] }); f.s.evidence.push({ ...f.s.evidence[0] });
  assert.equal(preview(f.s).summary.requests, 1);
  f.s.evidence.push({ ...f.s.evidence[0], personKey: 'conflict' }); assert.throws(() => preview(f.s), /reconciliation/);
});
test('O visits/interviews are human-review items without LINE/PDF gates, sends or notifications', () => {
  for (const kind of ['visit', 'interview']) { const f = fixture(); f.s.evidence = []; f.s.runtime.paused = true; f.request(kind); assert.equal(f.run().recommendation, 'human_handoff'); assert.equal(f.run().notificationSent, false); assert.equal(f.run().maySend, false); }
});
test('P the real adapter calls legacy audit and plans without writing rows or advancing grades', () => {
  const f = fixture(); f.request('monthly'); const before = JSON.stringify(f.s); const r = preview(f.s);
  assert.equal(JSON.stringify(f.s), before); assert.equal(r.annualUpdateOwner, 'existing_gas'); assert.deepEqual(r.mutations, []); assert.equal(r.sourceAudit.headerMappingVerified, true); assert.equal(r.mayChangeOwner, false);
});

test('stale row review, absent annual state and grade conflicts remain review items', () => {
  const f = fixture(); f.request('monthly'); f.s.rows[0][12] = 'new fact after review'; reason(f, 'history_review_required');
  f.refresh(); f.s.annualRows = []; reason(f, 'grade_or_course_review_required');
});
test('a stale annual year cannot silently enable this year monthly planning', () => {
  const f = fixture(); f.s.annualRows[0][6] = '2025'; f.request('monthly'); reason(f, 'grade_or_course_review_required');
});
test('a nonstudent never enters student monthly plans but can have the approved common initial reviewed', () => {
  const f = fixture(); f.fact('nonstudent'); f.request('monthly'); reason(f, 'outside_student_crm');
  f.s.requests = []; f.fact('initial_scope', { followedAt: NOW - 1000 }); f.request('initial'); reason(f, 'approved_initial_copy_review');
});
test('all output remains advisory even with every runtime guard nominally open', () => {
  const f = fixture(); f.request(); const original = globalThis.fetch; globalThis.fetch = () => { throw new Error('Network forbidden'); };
  try { const r = preview(f.s); assert.equal(r.decisions[0].blockedByRuntime.length, 0); assert.equal(r.maySend, false); assert.equal(r.mayImport, false); assert.deepEqual(r.mutations, []); } finally { globalThis.fetch = original; }
});
test('invalid facts and scopes fail closed without echoing private input', () => {
  for (const patch of [{ type: 'set_active' }, { crmId: IDS[1] }, { at: NOW + 1 }, { sourceRef: '' }]) {
    const f = fixture(); Object.assign(f.s.evidence[0], patch); assert.throws(() => preview(f.s), /^Error: Legacy preview requires reconciliation$/);
  }
  const f = fixture(); f.fact('hold_correction', { holdKey: 'missing' }); assert.throws(() => preview(f.s), /reconciliation/);
});
test('alias conflicts, duplicate IDs, future target months and duplicate catalog keys are rejected or held', () => {
  const f = fixture(); f.fact('identity', { igsid: '12345000002', personKey: 'different' }); f.request(); reason(f, 'identity_unverified_or_conflicting');
  for (const change of [s => s.rows.push([...s.rows[0]]), s => s.materials.push({ ...s.materials[0] }), s => { delete s.materials[0].key; }, s => { s.rows[0][21] = 'ABCDEF00-0000-4000-8000-000000000001'; }, s => { s.requests[0] = { id: 'request', crmId: IDS[0], kind: 'monthly', month: '2026-12' }; }]) {
    const x = fixture(); x.request(); change(x.s); assert.throws(() => preview(x.s), /reconciliation/);
  }
});
test('new restrictions after a correction stay active and delivery month labels require actual JST occurrence', () => {
  const f = fixture(); f.fact('hold', { holdKey: 'warning', scope: 'recipient' }, IDS[0], NOW - 5000);
  f.fact('hold_correction', { holdKey: 'warning' }, IDS[0], NOW - 4000);
  f.fact('hold', { holdKey: 'warning', scope: 'recipient' }, IDS[0], NOW - 3000); f.request(); reason(f, 'active_suppression');
  f.fact('delivery', { kind: 'monthly', month: '2026-10', status: 'sent' }); assert.throws(() => preview(f.s), /reconciliation/);
});
test('the CLI emits aggregates only, preserves the input and never exposes raw review data', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dir = await mkdtemp(join(root, '.preview-test-')); const path = join(dir, 'private.json');
  const f = fixture(); f.s.rows[0][12] = 'PRIVATE_SENTINEL_OLD_NOTES'; f.refresh(); f.request();
  const raw = JSON.stringify(f.s);
  try {
    await writeFile(path, raw);
    const p = spawnSync(process.execPath, [fileURLToPath(new URL('./legacy-recruitment-preview-cli.mjs', import.meta.url)), path], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr); const report = JSON.parse(p.stdout);
    assert.equal(report.summary.records, 1); assert.equal(report.decisions, undefined); assert.equal(report.maySend, false);
    for (const s of ['PRIVATE_SENTINEL', '架空', IDS[0], '12345000001', 'fixture:reviewed']) assert.ok(!p.stdout.includes(s));
    assert.equal(await readFile(path, 'utf8'), raw);
    await writeFile(path, '{"PRIVATE_SENTINEL":"bad input"}');
    const bad = spawnSync(process.execPath, [fileURLToPath(new URL('./legacy-recruitment-preview-cli.mjs', import.meta.url)), path], { encoding: 'utf8' });
    assert.equal(bad.status, 1); assert.equal(bad.stdout, ''); assert.ok(!bad.stderr.includes('PRIVATE_SENTINEL')); assert.ok(!bad.stderr.includes(path));
  } finally { await unlink(path).catch(() => {}); await rmdir(dir); }
});
