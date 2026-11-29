import { afterEach, expect, it, vi } from 'vitest';
import { InstagramClient } from '@ig-harness/ig-sdk';
import { checkAccountConnection } from '../account-connection.js';

afterEach(() => vi.unstubAllGlobals());
function setup(data: unknown, paging?: unknown) {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ data, paging })));
  vi.stubGlobal('fetch', fetch);
  const client = new InstagramClient({ accessToken: 'fake-token', igUserId: '111', connectionType: 'facebook_login', pageId: '222' });
  vi.spyOn(client, 'getMe').mockResolvedValue({ id: '111', username: 'shop' } as any);
  vi.spyOn(client, 'probeConversations').mockResolvedValue(undefined);
  vi.spyOn(client, 'getMyMedia').mockResolvedValue([]);
  return { client, fetch, subscribe: vi.spyOn(client, 'subscribeApp') };
}
it('accepts name for the exact Page app without demanding Messenger fields or POSTing', async () => {
  const f = setup([{ id: '999', subscribed_fields: ['name'] }]);
  const report = await checkAccountConnection(f.client, { subscribe: true, pageAppId: '999' });
  expect(report.webhook).toMatchObject({ state: 'ok', scope: 'page_installation', fields: ['name'], missingFields: [], subscribedNow: false });
  expect(report.ok).toBe(true);
  expect(f.subscribe).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledTimes(1);
});
it('does not count another app as installed', async () => {
  const f = setup([{ id: '888', subscribed_fields: ['messages', 'name'] }]);
  expect((await checkAccountConnection(f.client, { subscribe: false, pageAppId: '999' })).webhook.state).toBe('missing');
  expect(f.subscribe).not.toHaveBeenCalled();
});
for (const [label, data, paging] of [
  ['missing fields', [{ id: '999' }], undefined],
  ['duplicate app', [{ id: '999', subscribed_fields: ['name'] }, { id: '999', subscribed_fields: ['name'] }], undefined],
  ['incomplete listing', [{ id: '999', subscribed_fields: ['name'] }], { next: 'https://example.invalid/private' }],
  ['malformed list', {}, undefined],
] as const) it('holds '+label+' without replacing settings', async () => {
  const f = setup(data, paging);
  const report = await checkAccountConnection(f.client, { subscribe: true, pageAppId: '999' });
  expect(report.webhook.state).toBe('error');
  expect(report.ok).toBe(false);
  expect(f.subscribe).not.toHaveBeenCalled();
});
it('unknown app identity never reads or changes the Page', async () => {
  const f = setup([]);
  expect((await checkAccountConnection(f.client, { subscribe: true })).webhook.state).toBe('error');
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.subscribe).not.toHaveBeenCalled();
});

