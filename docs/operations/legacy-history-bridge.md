# Legacy history bridge during stopped preparation

The imported `recruitment_legacy_staging` table is read at the automatic
admission and final SDK transport boundaries. Its current batch never grants
permission to send. Changing follower metadata to `active` cannot override this
gate. Missing tables, unverified identities and conflicting matches remain held.
The owner/admin GET `/api/recruitment/legacy-decision` provides an account-scoped
decision without returning source cells, names, messages or credentials.

The reader verifies the full stored payload SHA256 before interpreting it.
Positive approved-PDF, initial and current-JST-month receipts suppress repeats.
Missing receipts do not prove that a message has never been sent. Scoped career
closure, student-CRM exclusion, recipient restrictions and unresolved identity
relations retain their separate reasons. A reviewed flag alone never authorizes
transport. No source Sheet or annual-progression owner is changed.

The `SOY-KUFU legacy history bridge while stopped` workflow has two phases.
`candidate` verifies the accepted deployed baseline, all 426 imported payload
hashes and the exact row-set digest, then builds code offline. `apply` requires
that exact candidate hash, saves and reads back the previous Worker bundle,
rechecks the baseline and makes one code-only content replacement. The existing
backend entry and recovery-bucket guard modules are preserved byte for byte.
Cloudflare configuration, bindings, assets, secrets, schema, account ownership,
the pause flag and preparation lock are preserved. Previous one-time bootstrap
and receiving deployments remain retired.

After replacement, the workflow verifies module hashes, unchanged settings,
all imported payloads, paused guardrails and an authenticated real legacy
decision. An unknown replacement outcome or failed postcheck never causes an
automatic retry or restoration. The old baseline fingerprint is pinned, so a
second dispatch after acceptance is held for reconciliation.

The same workflow can start from a main-branch change to
`scripts/legacy-bridge-request.json`. Its initial request is candidate-only.
An apply request must record the exact hash returned by that candidate run;
changing the request does not change the Worker bundle. This supports the
existing GitHub connector without extracting credentials or requiring a new
workflow-dispatch permission. Only this request and the workflow path trigger
the push entry; a normal source push does not deploy.

This connects **suppression and review**, not sending authorization. Releasing
the pause, transferring the owner epoch, completing per-person history review,
admitting future inbound windows and actual sending are separate work.

Validation: worker tests include account isolation, payload tampering, scoped
holds, month boundaries, missing evidence, duplicate recipients, authorization,
and an actual SDK send rejected before reservation or network. The optional
`LEGACY_IMPORT_SQL_DIR` test checks the private import locally; no private data
is checked into this repository or uploaded by CI.

Code-only update API reference:
https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/content/methods/update/
