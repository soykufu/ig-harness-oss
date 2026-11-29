import { expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { testDatabase } from '../../test-utils/d1.js';
import { evaluateLegacyRecord } from '../recruitment-legacy-state.js';

// Optional local private acceptance input; never upload CRM/history into Git.
it.skipIf(!process.env.LEGACY_IMPORT_SQL_DIR)('verifies the full private import without any transport or writes after loading',async()=>{
 const {sqlite}=await testDatabase();
 try{
  sqlite.exec("INSERT INTO ig_accounts(id,ig_user_id,access_token,created_at,updated_at) VALUES('25778413-9bf0-4009-ab16-1922a77f8870','17841402028638204','test','2026-01-01','2026-01-01'); INSERT INTO integration_settings(key,value) VALUES('outbound_paused','1');");
  const directory=process.env.LEGACY_IMPORT_SQL_DIR!;
  for(const name of(await readdir(directory)).filter(n=>/^\d+\.sql$/.test(n)).sort())sqlite.exec(await readFile(join(directory,name),'utf8'));
  const rows=sqlite.prepare('SELECT * FROM recruitment_legacy_staging ORDER BY source_row').all()as any[];expect(rows).toHaveLength(426);
  const before=sqlite.prepare('SELECT total_changes() n').get()?.n;let pdf=0,monthly=0,held=0,requests=0;
  for(const row of rows){
   const data=JSON.parse(row.payload_json);if(data.classifiedHolds.length)held++;
   for(const kind of ['initial','material','monthly']as const){
    const result=await evaluateLegacyRecord(row,data.identity?.igsid??'unverified',kind,Date.parse('2026-11-29T03:00:00Z'));requests++;
    expect(result.maySend).toBe(false);expect(result.mayImport).toBe(false);
    if(kind==='material'&&result.observedSent)pdf++;if(kind==='monthly'&&result.observedSent)monthly++;
   }
  }
  expect({requests,pdf,monthly,held}).toEqual({requests:1278,pdf:290,monthly:98,held:44});
  expect(sqlite.prepare('SELECT total_changes() n').get()?.n).toBe(before);expect(sqlite.prepare('SELECT count(*) n FROM recruitment_outbound_operations').get()?.n).toBe(0);
 }finally{sqlite.close();}
},20000);
