import type {GateCtaProof} from '../services/recruitment-gate-cta.js';
import type {GatePostbackProof} from '../services/recruitment-gate-postback.js';
import type {GateFollowupProof} from '../services/recruitment-gate-followup.js';
import {assertRecruitmentPublicReplyReady} from '../services/recruitment-public-reply.js';
import {type RecruitmentRichTest} from '../services/recruitment-rich-test.js';
import type {HumanReplyInput} from '../services/recruitment-human-reply.js';
import { readAppSecret, type CredentialEnv } from './credential-crypto.js';
import { rewriteTrackedMessage } from './outbound-tracking.js';
import { assertGraphAvailable, graphObserver } from './graph-observation.js';
import { sealToken, openToken } from './token-crypto.js';
import { InstagramClient, InstagramApiError, detectTokenConnectionType } from '@ig-harness/ig-sdk';
import {
  getDefaultIgAccount,
  getIgAccountById,
  getIgAccountByIgUserId,
  createIgAccount,
  accountConnectionType,
  type IgAccount,
} from '@ig-harness/db';
import type { Context } from 'hono';
import type { IgAccountRef } from '../services/line-cross-link.js';
import { refreshAccountTokenIfNeeded } from './ig-token.js';
import { decorateWithPresence, assertOutboundAllowed, OutboundPausedError } from '../services/human-touch.js';
import type { Env } from '../index.js';
import { recruitmentMessageLifecycle } from '../services/recruitment-message-lifecycle.js';
import { assertLegacyRecruitmentReadiness, LEGACY_IG_USER_ID } from '../services/recruitment-legacy-state.js';

export type AccountEnv = CredentialEnv & {
  OUTBOUND_PREPARATION_LOCK?: string;
  RECRUITMENT_LEDGER_ENFORCEMENT?: string;
  IG_USER_ID: string;
  IG_USERNAME?: string;
  IG_ACCESS_TOKEN: string;
  TOKEN_ENCRYPTION_KEY?: string;
  IG_GRAPH_API_VERSION?: string;
  IG_REQUIRE_APPSECRET_PROOF?: string;
  IG_APP_SECRET?: string;
  IG_CONNECTION_TYPE?: string;
};

/** Connection type for the env-seeded default account. */
export function envConnectionType(env: Pick<AccountEnv, 'IG_CONNECTION_TYPE'>, token: string): 'instagram_login' | 'facebook_login' {
  if (env.IG_CONNECTION_TYPE === 'facebook_login' || env.IG_CONNECTION_TYPE === 'instagram_login') return env.IG_CONNECTION_TYPE;
  return detectTokenConnectionType(token ?? '') ?? 'instagram_login';
}

const BACKFILL_TABLES = [
  'followers',
  'tags',
  'comment_rules',
  'scenarios',
  'broadcasts',
  'engagement_gates',
  'forms',
  'tracked_links',
  'rich_messages',
] as const;

const BACKFILL_FLAG_KEY = 'account_backfill_done';

/**
 * Stamp legacy NULL account_id rows with the default account id. Idempotent.
 * Sets a completion flag only when every table succeeded so a transient D1
 * failure on the first run is retried by later requests instead of leaving
 * rows invisible to the new account-scoped queries.
 */
async function backfillLegacyRows(db: D1Database, accountId: string): Promise<void> {
  let allOk = true;
  for (const table of BACKFILL_TABLES) {
    try {
      await db
        .prepare(`UPDATE ${table} SET account_id = ? WHERE account_id IS NULL`)
        .bind(accountId)
        .run();
    } catch (err) {
      allOk = false;
      console.error(`[accounts] backfill failed for ${table}:`, err);
    }
  }
  if (allOk) {
    try {
      await db
        .prepare(
          `INSERT INTO integration_settings (key, value) VALUES (?, '1')
           ON CONFLICT(key) DO UPDATE SET value = '1'`,
        )
        .bind(BACKFILL_FLAG_KEY)
        .run();
    } catch (err) {
      console.error('[accounts] backfill flag write failed (will retry):', err);
    }
  }
}

/**
 * Lazy migration for pre-multi-account deploys: when ig_accounts is empty,
 * seed the default account from env (preferring a fresher token from the
 * legacy ig_token_state singleton) and stamp every legacy row with its id.
 * Idempotent — returns immediately once any account row exists. Concurrent
 * first requests are resolved by the ig_user_id UNIQUE constraint: the loser
 * re-reads the winner's row and both backfill with the same id.
 */
export async function ensureDefaultAccount(env: AccountEnv, db: D1Database): Promise<void> {
  // Account reads must not seed credentials or adopt legacy NULL rows during
  // stopped preparation. Explicit registration has its own owner endpoint;
  // legacy ownership is reconciled separately before releasing this lock.
  if (env.OUTBOUND_PREPARATION_LOCK === '1') return;
  const existing = await db.prepare('SELECT id FROM ig_accounts LIMIT 1').first<{ id: string }>();
  if (existing) {
    // Seed already happened — but verify the legacy backfill completed.
    // A transient D1 error during the first run must not strand NULL rows
    // forever (scoped queries would never see them again).
    try {
      const flag = await db
        .prepare('SELECT value FROM integration_settings WHERE key = ?')
        .bind(BACKFILL_FLAG_KEY)
        .first<{ value: string }>();
      if (flag?.value === '1') return;
    } catch {
      // integration_settings missing (very old DB) — fall through to backfill.
    }
    const def = await getDefaultIgAccount(db);
    if (def) await backfillLegacyRows(db, def.id);
    return;
  }
  if (!env.IG_USER_ID) return;

  let accessToken = env.IG_ACCESS_TOKEN;
  let expiresAt: number | null = null;
  let refreshedAt: number | null = null;
  try {
    const row = await db
      .prepare('SELECT access_token, expires_at, refreshed_at FROM ig_token_state WHERE id = 1')
      .first<{ access_token: string; expires_at: number; refreshed_at: number }>();
    if (row && row.expires_at > Math.floor(Date.now() / 1000)) {
      accessToken = row.access_token;
      expiresAt = row.expires_at;
      refreshedAt = row.refreshed_at;
    }
  } catch {
    // Legacy table may not exist on fresh installs — env token is fine.
  }

  let accountId: string;
  try {
    const created = await createIgAccount(db, {
      igUserId: env.IG_USER_ID,
      username: env.IG_USERNAME ?? null,
      accessToken: await sealToken(accessToken, env.IG_USER_ID, env.TOKEN_ENCRYPTION_KEY),
      tokenExpiresAt: expiresAt,
      tokenRefreshedAt: refreshedAt,
      isDefault: true,
      connectionType: envConnectionType(env, accessToken),
    });
    accountId = created.id;
  } catch {
    const winner = await getIgAccountByIgUserId(db, env.IG_USER_ID);
    if (!winner) throw new Error('ensureDefaultAccount: seed failed');
    accountId = winner.id;
  }

  await backfillLegacyRows(db, accountId);
  if (env.TOKEN_ENCRYPTION_KEY) await db.prepare('DELETE FROM ig_token_state WHERE id=1').run();
}

/** Resolve the acting account for an API request: ?account_id= or default. */
export async function resolveAccount(c: Context<Env>): Promise<IgAccount | null> {
  await ensureDefaultAccount(c.env, c.env.DB);
  const qid = c.req.query('account_id');
  if (qid) return await getIgAccountById(c.env.DB, qid);
  return await getDefaultIgAccount(c.env.DB);
}

/**
 * Pure routing helper for webhook entries. entry.id is the receiving
 * business account's IG user id; unknown ids fall back to the only active
 * account (Meta test payloads, legacy single-account deploys) and are
 * ambiguous — thus skipped — once a second account exists.
 */
export function pickAccountForEntry(accounts: IgAccount[], entryId: string): IgAccount | null {
  const active = accounts.filter((a) => a.is_active === 1);
  const matched = accounts.find((a) => a.ig_user_id === entryId);
  if (matched) return matched.is_active === 1 ? matched : null;
  return active.length === 1 ? active[0]! : null;
}

export function toIgAccountRef(account: IgAccount, env?: CredentialEnv & {RECRUITMENT_LEDGER_ENFORCEMENT?:string}): IgAccountRef {
  return { id: account.ig_user_id, username: account.username ?? undefined,...(env?.RECRUITMENT_LEDGER_ENFORCEMENT==='1'?{recruitmentEnforced:true}:{}), ...(env ? { security: env } : {}) };
}

/** Per-account client. Refreshes the token in-band when it is near expiry. */
export async function getAccountClient(
  env: AccountEnv,
  db: D1Database,
  account: IgAccount,
  options: { forHealthProbe?: boolean; skipTokenRefresh?: boolean; noReadRetry?: boolean; recruitmentOperation?: { key: string; ownerEpoch: string; definitionVersion?: string; subjectVersion?: string; humanReply?: HumanReplyInput; richTest?: RecruitmentRichTest; gateFollowup?:GateFollowupProof;gatePostback?:GatePostbackProof;gateCta?:GateCtaProof } } = {},
): Promise<InstagramClient> {
  await assertGraphAvailable(db,account.id);
  if (!options.forHealthProbe) {
    const state=await db.prepare('SELECT value FROM integration_settings WHERE key=?').bind(`health:token_valid:${account.id}`).first<{value:string}>();
    let reason: string | undefined;
    try { const value=JSON.parse(state?.value ?? '{}'); if(value.ok===false) reason=value.reason; } catch { /* no trustworthy diagnostic */ }
    if (reason==='token_expired') throw new InstagramApiError('Instagram token requires reconnection',401,190);
    if (reason==='account_id_mismatch') throw new InstagramApiError('Stored Instagram user_id does not match the token',400,100);
  }
  account = { ...account, access_token: await openToken(account.access_token, account.ig_user_id, env.TOKEN_ENCRYPTION_KEY) };
  let token = account.access_token;
  if (!options.skipTokenRefresh) try {
    const refreshed = await refreshAccountTokenIfNeeded(env, db, account);
    if (refreshed.token) token = refreshed.token;
  } catch (err) {
    console.error(
      `[accounts] token refresh failed for ${account.ig_user_id}, using stored token:`,
      err,
    );
  }
  const proofSecret=env.IG_REQUIRE_APPSECRET_PROOF==='true' ? (await readAppSecret(account, env)) || env.IG_APP_SECRET : undefined;
  if (env.IG_REQUIRE_APPSECRET_PROOF==='true' && !proofSecret) throw new Error('Instagram App Secret required for appsecret_proof');
  let blockedUntil=0;
  const observe=graphObserver(db,account.id);
  const guard = async () => {
    if (env.OUTBOUND_PREPARATION_LOCK === '1') throw new OutboundPausedError();
    await assertOutboundAllowed(db);
    if (env.RECRUITMENT_LEDGER_ENFORCEMENT === '1' && !options.recruitmentOperation?.key) throw new Error('Recruitment operation key required');
  };
  const client = new InstagramClient({ accessToken:token,igUserId:account.ig_user_id,connectionType:accountConnectionType(account),pageId:account.page_id ?? null,apiVersion:env.IG_GRAPH_API_VERSION,appSecret:proofSecret,maxReadRetries:options.noReadRetry?0:undefined,
    messageLifecycle: env.RECRUITMENT_LEDGER_ENFORCEMENT === '1' ? recruitmentMessageLifecycle(db, account.id, options.recruitmentOperation, guard) : undefined,
    transformMessage: async (recipientId, message, recipient) => {
      let igsid = recipientId;
      if (!igsid && recipient.comment_id) {
        const row = await db.prepare('SELECT f.igsid FROM private_reply_attempts p JOIN followers f ON f.id=p.follower_id AND f.account_id=p.account_id WHERE p.account_id=? AND p.comment_id=?')
          .bind(account.id, recipient.comment_id).first<{ igsid: string }>();
        igsid = row?.igsid ?? '';
      }
      return rewriteTrackedMessage(env, igsid, message);
    },
    beforeMutation:async({method,path,body})=>{
      await guard();
      // Preparation currently leaves ledger enforcement disabled. Legacy
      // suppression must remain mandatory independently of that optional flag.
      if(account.ig_user_id===LEGACY_IG_USER_ID){
        const recipient=(body as {recipient?:{id?:unknown}}|undefined)?.recipient?.id;
        await assertLegacyRecruitmentReadiness(db,account.id,typeof recipient==='string'?recipient:'');
      }
      if(env.RECRUITMENT_LEDGER_ENFORCEMENT==='1'&&(!path.endsWith('/messages')||!body||typeof body!=='object'||!('message' in body))){
        if(options.recruitmentOperation?.key.startsWith('comment-public:'))await assertRecruitmentPublicReplyReady(db,account.id,options.recruitmentOperation,{method,path,body});
        else throw Error('Recruitment mutation purpose is not connected');
      }
    },
    beforeRequest:()=>{if(blockedUntil>Date.now())throw new InstagramApiError('Instagram API is cooling down',429,613,undefined,blockedUntil-Date.now());},
    onResponse:async observation=>{
      if(observation.status===429 || [4,17,32,613,80002].includes(observation.code ?? -1)) blockedUntil=Date.now()+(Number.isFinite(observation.retryAfterMs)?Math.max(1000,observation.retryAfterMs!):60_000);
      await observe(observation);
    },
  });
  // Enforced mode admits each actual message inside the SDK. Avoid sending
  // presence actions before quota admission (including nested rich blocks).
  if (env.RECRUITMENT_LEDGER_ENFORCEMENT === '1') return client;
  return decorateWithPresence(db, client, guard);
}

/** Read existing authority for each durable comment phase. This does not
 * reconcile ownership, unpause, or mint an epoch. Final SDK checks re-read it. */
export function recruitmentJobClientFactory(env: AccountEnv | undefined, db: D1Database, account: IgAccount) {
  if (env?.RECRUITMENT_LEDGER_ENFORCEMENT !== '1') return undefined;
  return async (key: string, definitionVersion?: string, subjectVersion?:string,gateFollowup?:GateFollowupProof,gatePostback?:GatePostbackProof,gateCta?:GateCtaProof): Promise<InstagramClient> => {
    if (!/^(comment|comment-dm|comment-public|step|broadcast|gate-followup|gate-reward|gate-reminder|gate-cta):.+/.test(key) || key.length > 500) throw new Error('Invalid comment operation identity');
    if ((key.startsWith('step:') || key.startsWith('broadcast:') || key.startsWith('comment-public:') || key.startsWith('gate-followup:')) && !/^[a-f0-9]{64}$/.test(definitionVersion??'')) throw new Error('Step version evidence required');
    if (key.startsWith('step:') && !/^[a-f0-9]{64}$/.test(subjectVersion??'')) throw Error('Step substitution evidence required');
    if(key.startsWith('gate-followup:')&&!gateFollowup)throw Error('Gate follow-up purpose required');
    if((key.startsWith('gate-reward:')||key.startsWith('gate-reminder:'))&&(!gatePostback||!definitionVersion))throw Error('Gate postback purpose required');
    if(key.startsWith('gate-cta:')&&(!gateCta||!/^[a-f0-9]{64}$/.test(definitionVersion??'')))throw Error('Gate CTA purpose required');
    const now = Date.now();
    const control = await db.prepare(`SELECT owner_epoch FROM recruitment_outbound_control WHERE account_id=? AND owner='harness' AND reconciled_at_ms BETWEEN ? AND ?`)
      .bind(account.id,now-60_000,now).first<{owner_epoch:string}>();
    if (!control?.owner_epoch) throw new Error('Comment ownership requires reconciliation');
    return getAccountClient(env, db, account, {skipTokenRefresh:true,recruitmentOperation:{key,ownerEpoch:control.owner_epoch,definitionVersion,subjectVersion,gateFollowup,gatePostback,gateCta}});
  };
}

export const commentJobClientFactory = recruitmentJobClientFactory;

