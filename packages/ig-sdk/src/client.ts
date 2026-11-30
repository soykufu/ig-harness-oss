import {renderRichActions} from './rich-actions.js';
export {MAX_RICH_MESSAGE_BLOCKS} from './rich-actions.js';
import { createAppSecretProof } from './proof.js';
import { graphApiVersion } from './config.js';
export { DEFAULT_GRAPH_API_VERSION } from './config.js';
import { parseGraphUsage, type GraphObservation } from './usage.js';
import { InstagramApiError, InstagramTransportError, safeMetaText } from './errors.js';
import type {
  SendTextPayload,
  SendImagePayload,
  SendTemplatePayload,
  SendQuickReplyPayload,
  GenericTemplateElement,
  QuickReplyItem,
  UserProfile,
  MediaInfo,
  RichMessageBlock,
  RichMessageContext,
  CreateContainerParams,
  ContainerStatus,
  PublishingLimit,
} from "./types.js";


export type MessageLifecycle = {
  before(payload: { recipient?: { id?: string; comment_id?: string }; message?: unknown }): Promise<string>;
  beforeFetch?(ticket: string): Promise<void>;
  acknowledged(ticket: string, response: unknown): Promise<void>;
  uncertain(ticket: string): Promise<void>;
};

/**
 * How the token was issued.
 * - instagram_login: Instagram API with Instagram Login (IGAA… tokens, graph.instagram.com)
 * - facebook_login: Instagram API with Facebook Login / Unified login (EAA… user or
 *   system-user tokens, graph.facebook.com). New Meta apps only offer this one.
 */
export type IgConnectionType = 'instagram_login' | 'facebook_login';
export const IG_CONNECTION_TYPES: readonly IgConnectionType[] = ['instagram_login', 'facebook_login'];

export function graphHost(connectionType: IgConnectionType = 'instagram_login'): string {
  return connectionType === 'facebook_login' ? 'https://graph.facebook.com' : 'https://graph.instagram.com';
}

/**
 * Best-effort token kind from its prefix. Facebook user / page / system-user
 * tokens start with "EAA"; Instagram Login tokens start with "IG" (IGAA/IGQV…).
 * Unknown prefixes return null so callers keep the historical default.
 */
export function detectTokenConnectionType(token: string): IgConnectionType | null {
  const value = token.trim();
  if (/^EAA/.test(value)) return 'facebook_login';
  if (/^IG/.test(value)) return 'instagram_login';
  return null;
}

/** Webhook fields subscribed on the IG user node (Instagram Login and Unified login). */
export const IG_WEBHOOK_FIELDS = ['messages', 'messaging_postbacks', 'messaging_referral', 'comments', 'mentions'] as const;
/**
 * Page-linked Facebook Login subscribes the Page edge, which takes Page field
 * names (plural messaging_referrals; IG comments arrive via the app-level
 * Instagram object subscription, not a Page field).
 */
export const PAGE_WEBHOOK_FIELDS = ['messages', 'messaging_postbacks', 'messaging_referrals'] as const;

export class InstagramClient {
  private accessToken: string;
  private igUserId: string;
  private baseUrl: string;
  readonly connectionType: IgConnectionType;
  private pageId?: string;
  private timeoutMs: number;
  private maxReadRetries: number;
  private onResponse?: (observation: GraphObservation) => Promise<void> | void;
  private appSecret?: string;
  private beforeRequest?: () => Promise<void> | void;
  private beforeMutation?: (request:{method:string;path:string;body:unknown})=>Promise<void>|void;
  private messageLifecycle?: MessageLifecycle;

  private transformMessage?: (recipientId: string, message: unknown, recipient: { id?: string; comment_id?: string }) => Promise<unknown>;

  constructor(opts: { beforeMutation?: (request:{method:string;path:string;body:unknown})=>Promise<void>|void; messageLifecycle?: MessageLifecycle; connectionType?: IgConnectionType; pageId?: string | null; transformMessage?: (recipientId: string, message: unknown, recipient: { id?: string; comment_id?: string }) => Promise<unknown>; accessToken: string; igUserId: string; apiVersion?: string; timeoutMs?: number; maxReadRetries?: number; appSecret?: string; beforeRequest?: () => Promise<void> | void; onResponse?: (observation: GraphObservation) => Promise<void> | void }) {
    this.accessToken = opts.accessToken;
    this.messageLifecycle = opts.messageLifecycle;
    this.transformMessage = opts.transformMessage;
    this.igUserId = opts.igUserId;
    const version = graphApiVersion(opts.apiVersion);
    this.appSecret = opts.appSecret;
    this.onResponse = opts.onResponse;
    this.beforeRequest = opts.beforeRequest;
    this.beforeMutation = opts.beforeMutation;
    this.connectionType = opts.connectionType ?? 'instagram_login';
    if (!IG_CONNECTION_TYPES.includes(this.connectionType)) throw new Error('Invalid connection type');
    this.pageId = opts.pageId || undefined;
    this.baseUrl = `${graphHost(this.connectionType)}/${version}`;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.maxReadRetries = opts.maxReadRetries ?? 2;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30_000) throw new Error('Invalid request timeout');
    if (!Number.isInteger(this.maxReadRetries) || this.maxReadRetries < 0 || this.maxReadRetries > 3) throw new Error('Invalid retry count');
  }

  private async request<T>(
    method: string, path: string, body?: unknown,
  ): Promise<T> {
    const payload = body as { recipient?: { id?: string; comment_id?: string }; message?: unknown } | undefined;
    const lifecycle = method === 'POST' && path.endsWith('/messages') && payload?.message ? this.messageLifecycle : undefined;
    if (!lifecycle) return this.requestTransport<T>(method, path, body);
    const ticket = await lifecycle.before(payload!);
    try {
      const response = await this.requestTransport<T>(method, path, body, () => lifecycle.beforeFetch?.(ticket));
      await lifecycle.acknowledged(ticket, response);
      return response;
    } catch (error) {
      // Never retry a message after a timeout, malformed success or failed
      // acknowledgement write. Propagate persistence failures to the caller.
      await lifecycle.uncertain(ticket);
      throw error;
    }
  }

  private async requestTransport<T>(
    method: string,
    path: string,
    body?: unknown,
    beforeFetch?: () => Promise<void> | undefined,
  ): Promise<T> {
    await this.beforeRequest?.();
    if (method === 'POST' && path.endsWith('/messages') && this.transformMessage && body && typeof body === 'object') {
      const payload = body as { recipient?: { id?: string; comment_id?: string }; message?: unknown };
      if (payload.message) body = { ...payload, message: await this.transformMessage(payload.recipient?.id ?? '', payload.message, payload.recipient ?? {}) };
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${this.accessToken}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let requestUrl = `${this.baseUrl}${path}`;
    if (this.appSecret) {
      const url = new URL(requestUrl); url.searchParams.set('appsecret_proof', await createAppSecretProof(this.accessToken,this.appSecret)); requestUrl = url.href;
    }
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
    const observe = async (value: GraphObservation) => { try { await this.onResponse?.(value); } catch { /* observability must not turn a successful send into an error */ } };
    for (let attempt = 0; ; attempt++) {
      // All asynchronous transformation/signing work and serialization has
      // finished. A rejected final admission must never reach fetch.
      if(!['GET','HEAD','OPTIONS'].includes(method))await this.beforeMutation?.({method,path,body});
      await beforeFetch?.();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let error: InstagramApiError | InstagramTransportError;
      try {
        const res = await fetch(requestUrl, {
          method, headers, signal: controller.signal,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        });
        const usage = parseGraphUsage(res.headers);
        let value: unknown;
        try { value=await res.json(); } catch (error) { if(res.ok) throw error; }
        const graphError=value && typeof value==='object' ? (value as {error?:{code?:number;error_subcode?:number;message?:string;type?:string}}).error : undefined;
        if (res.ok && !graphError) { await observe({ status: res.status, usage }); return value as T; }
        const graph=graphError ?? {};
        const retryHeader = res.headers?.get('retry-after');
        const retryMs = retryHeader ? (/^\d+$/.test(retryHeader) ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - Date.now()) : undefined;
        await observe({ status: res.status, code: graph.code, subcode: graph.error_subcode, retryAfterMs: retryMs, usage });
        error = new InstagramApiError(`Instagram API error ${res.status}${graph.code ? ` (code ${graph.code})` : ''}`, res.status, graph.code, graph.error_subcode, retryMs, safeMetaText(graph.message), safeMetaText(graph.type));
      } catch {
        // Never include a URL, token, or raw upstream response in the error.
        error = new InstagramTransportError(controller.signal.aborted);
      } finally { clearTimeout(timer); }
      const retryable = error instanceof InstagramTransportError || error.retryable;
      if (method !== 'GET' || !retryable || attempt >= this.maxReadRetries) throw error;
      const waitMs = error instanceof InstagramApiError && error.retryAfterMs !== undefined ? Math.max(0, error.retryAfterMs) : 250 * 2 ** attempt;
      // Do not sleep through a long upstream backoff inside a Worker invocation.
      if (!Number.isFinite(waitMs) || waitMs > 2000) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  /**
   * Messaging node. Instagram Login sends from the IG user. With Facebook
   * Login the documented node is the linked Page when one is known; without a
   * Page (Unified login with an Instagram-only business asset) the IG user id
   * is used, which Meta accepts for system-user tokens.
   */
  private messagesPath(): string {
    return `/${encodeURIComponent(this.webhookNode())}/messages`;
  }

  async sendText(recipientId: string, text: string): Promise<{ recipient_id: string; message_id: string }> {
    const payload: SendTextPayload = {
      recipient: { id: recipientId },
      message: { text },
    };
    return this.request("POST", this.messagesPath(), payload);
  }

  /** One private reply per comment. No automatic retries for mutations. */
  async sendPrivateReply(commentId: string, text: string): Promise<{ recipient_id: string; message_id: string }> {
    if (!commentId || !text || text.length > 1000) throw new Error('Private reply requires a comment ID and 1..1000 characters');
    const result=await this.request<{recipient_id:string;message_id:string}>('POST', this.messagesPath(), { recipient: { comment_id: commentId }, message: { text } });
    if (typeof result?.message_id!=='string' || !result.message_id || typeof result.recipient_id!=='string') throw new InstagramTransportError(false);
    return result;
  }

  async getCommentTimestamp(commentId: string): Promise<string> {
    const value = await this.request<{ timestamp?: string }>('GET', `/${encodeURIComponent(commentId)}?fields=timestamp`);
    if (!value.timestamp || !Number.isFinite(Date.parse(value.timestamp))) throw new Error('Comment creation time could not be verified');
    return value.timestamp;
  }

  async sendImage(recipientId: string, imageUrl: string): Promise<{ recipient_id: string; message_id: string }> {
    const payload: SendImagePayload = {
      recipient: { id: recipientId },
      message: {
        attachment: {
          type: "image",
          payload: { url: imageUrl },
        },
      },
    };
    return this.request("POST", this.messagesPath(), payload);
  }

  async sendGenericTemplate(
    recipientId: string,
    elements: GenericTemplateElement[],
  ): Promise<{ recipient_id: string; message_id: string }> {
    const payload: SendTemplatePayload = {
      recipient: { id: recipientId },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "generic",
            elements,
          },
        },
      },
    };
    return this.request("POST", this.messagesPath(), payload);
  }

  async sendQuickReply(
    recipientId: string,
    text: string,
    quickReplies: QuickReplyItem[],
  ): Promise<{ recipient_id: string; message_id: string }> {
    const payload: SendQuickReplyPayload = {
      recipient: { id: recipientId },
      message: { text, quick_replies: quickReplies },
    };
    return this.request("POST", this.messagesPath(), payload);
  }

  /**
   * Sender actions: mark_seen (既読) and typing_on/typing_off (入力中).
   * These are not messages — the payload carries no `message` key, so
   * transformMessage hooks are bypassed by request() by design.
   */
  async sendSenderAction(
    recipientId: string,
    action: "mark_seen" | "typing_on" | "typing_off",
  ): Promise<void> {
    if (!recipientId) throw new Error('Sender action requires a recipient ID');
    await this.request("POST", this.messagesPath(), {
      recipient: { id: recipientId },
      sender_action: action,
    });
  }

  /**
   * Cheapest possible token liveness probe. Succeeds only when the token is
   * actually usable — expiry alone misses checkpoint/freeze invalidation
   * (OAuthException code 190), which is exactly what monitoring must catch.
   */
  async getMe(): Promise<{ user_id?: string; username?: string; id?: string }> {
    if (this.connectionType === 'facebook_login') {
      // A Facebook / system-user token's /me is the Facebook user, not the IG
      // account. Read the IG user node and expose it in the Instagram Login shape
      // so health probes compare the same identifier.
      if (!/^\d+$/.test(this.igUserId)) throw new Error('Facebook Login requires a numeric Instagram user id');
      const value = await this.request<{ id?: string; username?: string }>('GET', `/${this.igUserId}?fields=id,username`);
      return { user_id: value.id, username: value.username, id: value.id };
    }
    return this.request("GET", `/me?fields=user_id,username`);
  }

  /**
   * The account's real Instagram follower count, read from the IG user node.
   * There is no API to list followers, but the aggregate count is available.
   * Returns null when the field is absent from the response.
   */
  async getMyFollowerCount(): Promise<number | null> {
    const value =
      this.connectionType === 'facebook_login'
        ? await this.request<{ followers_count?: number }>(
            'GET',
            `/${this.igUserId}?fields=followers_count`,
          )
        : await this.request<{ followers_count?: number }>(
            'GET',
            `/me?fields=followers_count`,
          );
    return typeof value.followers_count === 'number' ? value.followers_count : null;
  }

  /**
   * Facebook Login / Unified login only: IG professional accounts this token
   * can act for. Unified login system-user tokens list them through
   * /me/assigned_instagram_accounts (no Page); Page-linked Facebook Login user
   * tokens through /me/accounts → instagram_business_account.
   */
  async listLinkedInstagramAccounts(): Promise<Array<{ pageId?: string; pageName?: string; pageAccessToken?: string; igUserId: string; username?: string }>> {
    if (this.connectionType !== 'facebook_login') throw new Error('Linked account lookup requires Facebook Login');
    try {
      const assigned = await this.readAllPages<{ id?: string; username?: string }>('/me/assigned_instagram_accounts?fields=id,username&limit=100');
      const found = assigned.flatMap((a) => (a.id && /^\d+$/.test(a.id) ? [{ igUserId: a.id, username: a.username }] : []));
      if (found.length) return found;
    } catch (error) {
      // Not a system-user token (or edge unavailable): fall back to Pages.
      if (!(error instanceof InstagramApiError)) throw error;
    }
    // access_token here is the Page access token: Page-linked messaging and
    // Page webhook subscriptions require it rather than the user token.
    const pages = await this.readAllPages<{ id?: string; name?: string; access_token?: string; instagram_business_account?: { id?: string; username?: string } }>(
      '/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100',
    );
    return pages.flatMap((page) => {
      const ig = page.instagram_business_account;
      if (!page.id || !ig?.id || !/^\d+$/.test(ig.id)) return [];
      return [{ pageId: page.id, pageName: page.name, igUserId: ig.id, username: ig.username, ...(typeof page.access_token === 'string' && page.access_token ? { pageAccessToken: page.access_token } : {}) }];
    });
  }

  /**
   * Facebook Login only: when the token itself is a Page access token, its
   * /me is the Page. Returns the Page and its linked IG account, or null when
   * /me is not a Page with an IG account (user / system-user tokens).
   */
  async getTokenPage(): Promise<{ pageId: string; igUserId: string } | null> {
    if (this.connectionType !== 'facebook_login') throw new Error('Page lookup requires Facebook Login');
    try {
      const me = await this.request<{ id?: string; instagram_business_account?: { id?: string } }>('GET', '/me?fields=id,instagram_business_account');
      const igUserId = me.instagram_business_account?.id;
      return me.id && igUserId && /^\d+$/.test(igUserId) ? { pageId: me.id, igUserId } : null;
    } catch (error) {
      if (error instanceof InstagramApiError) return null;
      throw error;
    }
  }

  /** Follow Graph cursor pagination (bounded) so discovery never decides on a partial list. */
  private async readAllPages<T>(path: string, maxPages = 10): Promise<T[]> {
    const items: T[] = [];
    let after: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const json = await this.request<{ data?: T[]; paging?: { cursors?: { after?: string }; next?: string } }>('GET', after ? `${path}&after=${encodeURIComponent(after)}` : path);
      items.push(...(json.data ?? []));
      after = json.paging?.next ? json.paging.cursors?.after : undefined;
      if (!after) return items;
    }
    throw new Error('Too many linked accounts to list; enter the Instagram user ID explicitly');
  }

  /**
   * Subscribe this account to the app's webhooks. Instagram Login and Unified
   * login subscribe the IG user (POST /{ig-user-id}/subscribed_apps); Page-linked
   * Facebook Login subscribes the Page when one is known. Returns the node.
   */
  /** Node that owns the per-account webhook subscription (see subscribeWebhooks). */
  webhookNode(): string {
    return this.connectionType === 'facebook_login' && this.pageId ? this.pageId : this.igUserId;
  }

  isPageLinked(): boolean {
    return this.connectionType === 'facebook_login' && Boolean(this.pageId);
  }

  /** Page installation is distinct from Instagram object fields. Match the
   * exact app; another installed app must never satisfy this account's check. */
  async getPageAppSubscription(appId: string): Promise<{ installed: boolean; fields: string[] }> {
    if (!this.isPageLinked() || !/^\d{1,64}$/.test(appId)) throw new Error('Page app identity is unavailable');
    const json = await this.request<{ data?: Array<{ id?: string; subscribed_fields?: string[] }>; paging?: { next?: unknown } }>('GET', `/${encodeURIComponent(this.webhookNode())}/subscribed_apps`);
    if (!Array.isArray(json.data) || json.paging?.next) throw new Error('Page subscription listing is incomplete');
    const rows = json.data.filter(row => row.id === appId);
    if (rows.length > 1) throw new Error('Page subscription identity is ambiguous');
    if (!rows.length) return { installed: false, fields: [] };
    const fields = rows[0]!.subscribed_fields;
    if (!Array.isArray(fields) || fields.some(f => typeof f !== 'string' || !/^[a-z_]{1,64}$/.test(f)) || new Set(fields).size !== fields.length) throw new Error('Page subscription fields are unreadable');
    return { installed: fields.length > 0, fields };
  }

  /**
   * Required webhook fields for this connection type. Page-linked accounts
   * use the Page field set (`messaging_referrals`, no IG-only extras);
   * IG-user subscriptions use the Instagram field set.
   */
  requiredWebhookFields(): readonly string[] {
    return this.connectionType === 'facebook_login' && this.pageId ? PAGE_WEBHOOK_FIELDS : IG_WEBHOOK_FIELDS;
  }

  async subscribeWebhooks(fields?: readonly string[]): Promise<{ node: string; fields: string[] }> {
    fields ??= this.requiredWebhookFields();
    if (!fields.length || fields.some((f) => !/^[a-z_]+$/.test(f))) throw new Error('Invalid webhook field list');
    const node = this.webhookNode();
    const path = `/${encodeURIComponent(node)}/subscribed_apps`;
    const qs = new URLSearchParams({ subscribed_fields: fields.join(',') });
    const result = await this.request<{ success?: boolean }>('POST', `${path}?${qs.toString()}`);
    if (result?.success !== true) throw new InstagramTransportError(false);
    const current = await this.request<{ data?: Array<{ subscribed_fields?: string[] }> }>('GET', path);
    const active = new Set((current.data ?? []).flatMap((entry) => entry.subscribed_fields ?? []));
    const missing = fields.filter((field) => !active.has(field));
    if (missing.length) throw new Error(`Webhook subscription is incomplete: ${missing.join(',')}`);
    return { node, fields: [...fields] };
  }

  async getUserProfile(igsid: string): Promise<UserProfile> {
    return this.request("GET", `/${igsid}?fields=id,username,name,profile_pic,is_user_follow_business,is_business_follow_user,follower_count,is_verified_user`);
  }

  /**
   * List comments on a media (post). Used by the dashboard to preview commenters.
   */
  async getMediaComments(mediaId: string, limit = 50): Promise<Array<{ id: string; text: string; username: string; from_id: string; timestamp: string }>> {
    const json = await this.request<{ data?: Array<{ id: string; text: string; username?: string; from?: { id: string; username: string }; timestamp: string }> }>(
      'GET', `/${mediaId}/comments?fields=id,text,username,from{id,username},timestamp&limit=${limit}`,
    );
    return (json.data ?? []).map((c) => ({
      id: c.id,
      text: c.text,
      username: c.from?.username ?? c.username ?? '',
      from_id: c.from?.id ?? '',
      timestamp: c.timestamp,
    }));
  }

  async replyToComment(commentId: string, message: string): Promise<{ id: string }> {
    // Use the documented message parameter encoding; access level is a separate concern.
    return this.request('POST', `/${commentId}/replies?message=${encodeURIComponent(message)}`);
  }

  // ── B-14: mentions ──

  /** Fetch a comment that mentioned this account (mentioned_comment webhook). */
  async getMentionedComment(commentId: string): Promise<{ id: string; text?: string; username?: string; timestamp?: string; media?: { id: string; media_product_type?: string } }> {
    return this.request('GET', `/${encodeURIComponent(commentId)}?fields=id,text,username,timestamp,media{id,media_product_type}`);
  }

  /** Fetch a media whose caption mentioned this account (mentioned_media webhook). */
  async getMentionedMedia(mediaId: string): Promise<{ id: string; caption?: string; username?: string; media_type?: string; timestamp?: string }> {
    return this.request('GET', `/${encodeURIComponent(this.igUserId)}/mentioned_media?media_id=${encodeURIComponent(mediaId)}&fields=id,caption,username,media_type,timestamp`);
  }

  /**
   * Reply to a mention: POST /{ig-user-id}/mentions. A comment mention needs
   * the comment_id; a caption mention replies on the media itself.
   */
  async sendMentionReply(message: string, commentId?: string, mediaId?: string): Promise<{ id: string }> {
    const qs = new URLSearchParams({ message });
    if (commentId) qs.set('comment_id', commentId);
    if (mediaId) qs.set('media_id', mediaId);
    return this.request('POST', `/${encodeURIComponent(this.igUserId)}/mentions?${qs.toString()}`);
  }

  // ── B-15: live comments ──

  /** Media the account is currently broadcasting live (empty = not live). */
  async getLiveMediaIds(): Promise<string[]> {
    const json = await this.request<{ data?: Array<{ id: string }> }>('GET', `/${encodeURIComponent(this.igUserId)}/live_media?fields=id`);
    return (json.data ?? []).map((row) => row.id);
  }

  // ── B-18: comment moderation ──

  /**
   * Hide a comment: POST /{comment-id}?hide=true (Comment moderation).
   * Reversible via the same endpoint with hide=false.
   */
  async hideComment(commentId: string): Promise<{ success?: boolean }> {
    return this.request('POST', `/${encodeURIComponent(commentId)}?hide=true`);
  }

  /** Un-hide a previously hidden comment. */
  async unhideComment(commentId: string): Promise<{ success?: boolean }> {
    return this.request('POST', `/${encodeURIComponent(commentId)}?hide=false`);
  }

  // ── B-19: ice breakers / persistent menu (messenger_profile) ──

  async setMessengerProfile(payload: Record<string, unknown>): Promise<{ success?: boolean }> {
    return this.request('POST', `/${encodeURIComponent(this.igUserId)}/messenger_profile`, payload);
  }

  async getMessengerProfile(fields: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/${encodeURIComponent(this.igUserId)}/messenger_profile?fields=${encodeURIComponent(fields)}`);
  }

  async deleteMessengerProfile(fields: string): Promise<{ success?: boolean }> {
    return this.request('DELETE', `/${encodeURIComponent(this.igUserId)}/messenger_profile?fields=${encodeURIComponent(fields)}`);
  }

  /**
   * Subscribe this Instagram professional account to the app's webhooks
   * (POST /{ig-user-id}/subscribed_apps). Without it, comments/DMs never
   * reach the webhook even when the app-level subscription is configured.
   */
  async subscribeApp(fields: readonly string[]): Promise<{ success?: boolean }> {
    if (!fields.length || fields.some((f) => !/^[a-z_]+$/.test(f))) throw new Error('Invalid webhook field list');
    // Connection-type aware: Unified login with a linked Page subscribes the
    // Page node; otherwise the IG user node.
    return this.request('POST', `/${encodeURIComponent(this.webhookNode())}/subscribed_apps?subscribed_fields=${encodeURIComponent(fields.join(','))}`);
  }

  /** Webhook fields this account is currently subscribed to for the app. */
  async getSubscribedFields(): Promise<string[]> {
    const json = await this.request<{ data?: Array<{ subscribed_fields?: string[] }> }>('GET', `/${encodeURIComponent(this.webhookNode())}/subscribed_apps`);
    return [...new Set((json.data ?? []).flatMap((entry) => entry.subscribed_fields ?? []))];
  }

  /** Read-only probe that requires instagram_business_manage_messages. */
  async probeConversations(): Promise<void> {
    await this.request('GET', `/me/conversations?platform=instagram&limit=1&fields=id`);
  }

  /** Read one exact recipient's current conversation. No pagination URLs or
   * credentials leave this client, and no read receipt/send operation exists. */
  async readConversationAudit(recipientId: string, after?: string) {
    if (!this.isPageLinked() || !/^\d{5,32}$/.test(recipientId) || (after !== undefined && (!after || after.length > 4096))) throw new Error('Invalid audit identity');
    type Edge = { data?: any[]; paging?: { next?: unknown; cursors?: { after?: unknown } } };
    const fields = 'id,participants{id},updated_time' + (after ? '' : ',messages.limit(50){id,from{id},created_time,message}');
    const qs = new URLSearchParams({ platform: 'instagram', user_id: recipientId, fields, limit: '2' });
    const listing = await this.request<Edge>('GET', `/${encodeURIComponent(this.webhookNode())}/conversations?${qs}`);
    if (!Array.isArray(listing.data) || listing.data.length !== 1 || listing.paging?.next) throw new Error('Conversation identity is unverified');
    const conversation = listing.data[0];
    const participants = conversation?.participants?.data;
    if (!Array.isArray(participants) || !participants.some(p => [this.igUserId, this.pageId].includes(p.id)) || participants.filter(p => ![this.igUserId, this.pageId].includes(p.id)).length !== 1 || !participants.some(p => p.id === recipientId) || typeof conversation.id !== 'string' || !/^[A-Za-z0-9:_-]{1,256}$/.test(conversation.id)) throw new Error('Conversation identity is unverified');
    const edge: Edge = after ? await this.request<Edge>('GET', `/${encodeURIComponent(conversation.id)}/messages?${new URLSearchParams({fields:'id,from{id},created_time,message',limit:'50',after})}`) : conversation.messages;
    if (!edge || !Array.isArray(edge.data) || edge.data.length > 50) throw new Error('Message listing is unverified');
    const messages = edge.data.map(m => {
      if (typeof m.id !== 'string' || !m.id || typeof m.from?.id !== 'string' || typeof m.created_time !== 'string' || !Number.isFinite(Date.parse(m.created_time)) || (m.message !== undefined && typeof m.message !== 'string')) throw new Error('Message identity is unverified');
      const direction = [this.igUserId, this.pageId].includes(m.from.id) ? 'outbound' : m.from.id === recipientId ? 'inbound' : 'unknown';
      return {id:m.id,at:new Date(m.created_time).toISOString(),direction,text:m.message ?? '',textAvailable:typeof m.message==='string' && m.message.length>0};
    });
    const next = edge.paging?.next ? edge.paging?.cursors?.after : null;
    if (edge.paging?.next && (typeof next !== 'string' || !next || next.length > 4096 || next === after)) throw new Error('Message pagination is unverified');
    return {conversationId:conversation.id,updatedAt:conversation.updated_time ?? null,messages,nextCursor:typeof next==='string'?next:null,complete:!edge.paging?.next};
  }

  /** Only aggregate recent account-wide send timestamps for the shared
   * rolling-hour check. This reads every conversation page; no text returns. */
  async readRecentOutboundAudit(asOf: number, after?: string) {
    if(!this.isPageLinked()||!Number.isSafeInteger(asOf)||asOf>Date.now()+5000||asOf<Date.now()-600000||after!==undefined&&(!after||after.length>4096))throw Error('Invalid audit interval');
    const qs=new URLSearchParams({platform:'instagram',fields:'id,updated_time',limit:'100',...(after?{after}:{})});
    const body=await this.request<any>('GET',`/${encodeURIComponent(this.webhookNode())}/conversations?${qs}`);
    if(!Array.isArray(body.data)||body.data.length>100)throw Error('Recent conversation listing is unverified');
    const outboundTimes:number[]=[],conversationIds:string[]=[];let coverageComplete=true;
    for(const c of body.data){
      if(typeof c.id!=='string'||!c.id)throw Error('Recent conversation listing is unverified');conversationIds.push(c.id);
      const updated=Date.parse(c.updated_time);if(!Number.isFinite(updated)||updated>asOf+5000)throw Error('Conversation time is unverified');
      // Old conversations cannot contain an outbound message in this hour.
      // Fetch message timestamps only for conversations updated in the window.
      if(updated<=asOf-3600000)continue;
      const recent=await this.request<any>('GET',`/${encodeURIComponent(c.id)}?fields=messages.limit(50){id,from{id},created_time}`);
      if(!Array.isArray(recent.messages?.data))throw Error('Recent message listing is unverified');
      c.messages=recent.messages;
      let oldest=Infinity;
      for(const m of c.messages.data){const at=Date.parse(m.created_time);if(typeof m.id!=='string'||typeof m.from?.id!=='string'||!Number.isFinite(at)||at>asOf+5000)throw Error('Recent message time is unverified');oldest=Math.min(oldest,at);if([this.igUserId,this.pageId].includes(m.from.id)&&at>asOf-3600000&&at<=asOf)outboundTimes.push(at);}
      if((c.messages.paging?.next&&oldest>asOf-3600000)||(!c.messages.data.length&&updated>asOf-3600000))coverageComplete=false;
    }
    const next=body.paging?.next?body.paging?.cursors?.after:null;
    if(body.paging?.next&&(typeof next!=='string'||!next||next.length>4096||next===after))throw Error('Recent conversation pagination is unverified');
    return{conversationIds,outboundTimes,coverageComplete,nextCursor:typeof next==='string'?next:null,complete:!body.paging?.next,asOf};
  }

  /** Read-only probe that requires instagram_business_manage_comments. */
  async probeMediaComments(mediaId: string): Promise<void> {
    await this.request('GET', `/${encodeURIComponent(mediaId)}/comments?fields=id&limit=1`);
  }

  /**
   * Post a top-level comment to owned media. This is visibly different from
   * a nested reply and does not bypass permission/access-level requirements.
   */
  async postCommentToMedia(mediaId: string, message: string): Promise<{ id: string }> {
    return this.request('POST', `/${mediaId}/comments?message=${encodeURIComponent(message)}`);
  }

  async getMediaInfo(mediaId: string): Promise<MediaInfo> {
    return this.request(
      "GET",
      `/${mediaId}?fields=id,caption,media_type,media_product_type,media_url,thumbnail_url,timestamp,permalink`,
    );
  }

  /**
   * List the authenticated user's own media (posts + reels).
   * Callers typically filter by media_product_type === 'REELS' for reels only.
   */
  async getMyMedia(limit = 50): Promise<MediaInfo[]> {
    const json = await this.request<{ data?: MediaInfo[] }>('GET', `/${this.igUserId}/media?fields=id,caption,media_type,media_product_type,media_url,thumbnail_url,timestamp,permalink&limit=${limit}`);
    return json.data ?? [];
  }

  /**
   * Send a multi-block rich message. Each block expands to one IG Messenger
   * API call. Blocks are bounded and dispatched sequentially without artificial
   * sleeps; larger sequences belong in a durable delivery queue.
   *
   * Placeholders are interpolated before dispatch:
   *   {IGSID}, {GATE_ID}, {DELIVERY_ID}, {REWARD_URL}, {FOLLOWER_USERNAME}
   */
  async sendRichMessage(
    recipientId: string,
    blocks: RichMessageBlock[],
    context: RichMessageContext = {},
  ): Promise<{ sentBlocks: number }> {
    const actions=renderRichActions(recipientId,blocks,context);
    for(const action of actions){
      switch(action.type){
        case 'text':await this.sendText(recipientId,action.text);break;
        case 'image':await this.sendImage(recipientId,action.url);break;
        case 'template':await this.sendGenericTemplate(recipientId,action.elements);break;
        case 'quick_reply':await this.sendQuickReply(recipientId,action.text,action.replies);break;
      }
    }
    return {sentBlocks:actions.length};
  }

  /**
   * Create a media container (step 1 of Content Publishing).
   * POST /{ig-user-id}/media — params go in the query string (Graph API style,
   * same as postCommentToMedia).
   */
  async createMediaContainer(params: CreateContainerParams): Promise<{ id: string }> {
    const qs = new URLSearchParams();
    if (params.imageUrl) qs.set('image_url', params.imageUrl);
    if (params.videoUrl) qs.set('video_url', params.videoUrl);
    if (params.mediaType) qs.set('media_type', params.mediaType);
    if (params.caption) qs.set('caption', params.caption);
    if (params.children && params.children.length > 0) {
      qs.set('children', params.children.join(','));
    }
    if (params.isCarouselItem) qs.set('is_carousel_item', 'true');
    if (params.mediaType === 'REELS') {
      if (params.coverUrl) qs.set('cover_url', params.coverUrl);
      else if (params.thumbOffset !== undefined) qs.set('thumb_offset', String(params.thumbOffset));
    }
    const result=await this.request<{id:string}>('POST', `/${this.igUserId}/media?${qs.toString()}`);
    if (typeof result?.id!=='string' || !result.id) throw new InstagramTransportError(false);
    return result;
  }

  /** Check container processing status (videos are processed asynchronously). */
  async getContainerStatus(creationId: string): Promise<ContainerStatus> {
    return this.request('GET', `/${creationId}?fields=status_code,status`);
  }

  /** Publish a FINISHED container (step 2 of Content Publishing). */
  async publishMedia(creationId: string): Promise<{ id: string }> {
    const qs = new URLSearchParams({ creation_id: creationId });
    const result=await this.request<{id:string}>('POST', `/${this.igUserId}/media_publish?${qs.toString()}`);
    if (typeof result?.id!=='string' || !result.id) throw new InstagramTransportError(false);
    return result;
  }

  /** Fetch the account's current publishing quota; do not assume one fixed cap. */
  async getPublishingLimit(): Promise<PublishingLimit> {
    const res = await this.request<{ data?: PublishingLimit[] }>(
      'GET',
      `/${this.igUserId}/content_publishing_limit?fields=quota_usage,config`,
    );
    return res.data?.[0] ?? { quota_usage: 0 };
  }
}

