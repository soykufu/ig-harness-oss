# Legacy recruitment preview

This is a local preparation adapter. It joins the existing 21-column legacy
audit, the appended CRM UUID, annual-management rows and reviewed evidence.
It does not register followers, write a database, send messages, notify staff,
advance grades, change ownership, or enable delivery. It is not mounted on a
Worker route or scheduler. All results, including `candidate`, have
`maySend: false` and `mayImport: false`.

## Local entry

Run `node scripts/legacy-recruitment-preview-cli.mjs <private-local-input.json>`.
The input must remain outside the repository. Never put a real ledger,
credentials, source conversations or an evidence manifest in a public commit
or CI artifact. stdout contains aggregate counts and fixed reason codes only.
Invalid input emits a generic error and no partial report. The size limit is
4 MiB; the adapter accepts at most 500 ledger rows and 1,000 requests.

The required input shape is:

- `headers`: the exact 21 `LEGACY_STUDENT_HEADERS` plus `CRM管理ID`.
- `rows`: formatted cell values from A5:V of 04_学生管理 (strings/null).
- `annualRows`: A2:K of 17_CRM年次管理. CRM UUIDs must be unique; a missing,
  inconsistent or stale annual year holds grade-dependent recommendations.
- `asOf`: an explicit UTC epoch millisecond observation time.
- `requests`: `{ id, crmId, kind, materialKey?, month?, lastInboundAt? }`.
  Kinds are initial/material/monthly/followup/question/visit/interview. Monthly
  requests name the current JST calendar month. `lastInboundAt` must be an
  independently observed inbound timestamp, never legacy J or check-date S.
- `evidence`: separately reviewed records with common
  `{ id, crmId, type, at, sourceRef }` and the type-specific fields below.
- `materials`: reviewed logical content keys, exact HTTPS URLs, versions and
  source references. Ambiguous old M001/M002/M003 labels are not content keys.
- `runtime`: observed pause, preparation lock, owner, shared-ledger status and
  actual outbound times. Unknown values add blockers. Even nominally open
  runtime settings do not create send permission in this adapter.

## Reviewed evidence

These inputs are reviewer assertions for an offline preview. A source label or
`reviewed: true` is not cryptographic authentication or permission to send.
The future production collector must establish provenance and freshness before
any admission integration is proposed. This module never writes the existing
`recruitment_delivery` active namespace or clears an inbound hold.

| Type | Fields and meaning |
| --- | --- |
| identity | `igsid`, `personKey`: an explicitly established identity; no name, username or direct/t inference. Conflicts hold. Confirmed aliases share one personKey. |
| history_review | `rowFingerprint`: exact `legacyRowFingerprint(row)` of the reviewed 22 cells, including both memo columns and stop reasons. Required for every confirmed alias; stale reviews hold. |
| delivery | `kind`, `status` (sent/uncertain), plus `materialKey` or `month` when applicable. Include manual sends. Sent history is never reset by raw old text; uncertain is sticky and requires separate reconciliation. Monthly labels must match the actual event's JST month. |
| hold | `holdKey`, `scope`: all_dm/new_graduate/student_crm/recipient/identity. Preserve the actual restriction's scope. |
| hold_correction | `holdKey`: only the exact older hold on the same CRM record is corrected. A later recurrence remains active. No correction can clear an uncertain delivery. |
| info_reply | `promisedMaterialKey`, `knownFields`: reviewed fulfillment of the original promise. knownFields combines already established and newly answered name/school/grade; do not ask those fields again. No additional “please send the PDF” wording is needed. |
| initial_scope | `followedAt`: the verified follow date is within the existing approval scope, at/after 2026-10-21 15:39 JST. Does not prove an API transport is available. |
| nonstudent | Excludes student monthly/material planning. Does not invent a grade or prevent review of an otherwise approved common initial greeting. |

Unstructured notes and material labels are never interpreted automatically as
identity proof, a sent receipt, a release of a stop, or a new API window. A
reviewer must account for the entire row before issuing a matching row review.
Do not simply stamp all 426 rows as reviewed to obtain candidate counts.

## Results and remaining acceptance

Recommendations are hold/already_done/not_applicable/human_handoff/candidate.
Human handoff is a review item; `notificationSent` remains false, and all
suppression stays in force. A second candidate for the same confirmed person,
action, material/month is held even under a different request ID or alias.

`pnpm test:legacy-preview` runs the 16 A–P preparation scenarios, additional
validation/stale-review cases and the actual local CLI boundary. Combine this
with the existing Worker transport/queue tests for last-moment stop checks,
atomic quota reservation, uncertain delivery and signed-event deduplication.
This proves local composition, not live Meta reception/sending or operation of
the existing Google Apps Script. Annual updates remain owned by the existing
GAS. No code for re-importing forms or advancing grades is added here.

Still required before production: establish each real identity and reviewed
history, resolve material catalog URLs/versions, collect scoped corrections,
verify single-sender ownership and current API windows, test the live staff
handoff, and review any concrete deployment/cutover separately. Pending queue
items must not be drained as part of preview acceptance.
