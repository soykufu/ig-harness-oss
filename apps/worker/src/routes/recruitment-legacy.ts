import { Hono } from 'hono';
import type { Env } from '../index.js';
import { resolveAccount } from '../lib/accounts.js';
import { requireRole } from '../middleware/role-guard.js';
import { readLegacyDecision, type LegacyKind } from '../services/recruitment-legacy-state.js';

export const recruitmentLegacy = new Hono<Env>();
recruitmentLegacy.get('/api/recruitment/legacy-decision', requireRole('owner', 'admin'), async c => {
  c.header('Cache-Control', 'no-store');
  const account = await resolveAccount(c);
  if (!account) return c.json({success: false, error: 'account not found'}, 404);
  const kind = c.req.query('kind'), igsid = c.req.query('igsid');
  if (!igsid || !/^\d{5,32}$/.test(igsid) || !['initial','material','monthly'].includes(kind ?? '')) return c.json({success:false,error:'invalid request'},400);
  const data = await readLegacyDecision(c.env.DB, account.id, igsid, kind as LegacyKind);
  // No source cells, names, message bodies or recipient IDs in this response.
  return c.json({success:true,data});
});
