import { readFile, stat } from 'node:fs/promises';
import { previewLegacyRecruitment } from './legacy-recruitment-preview.mjs';

// Explicit local file only; never fetch Sheets, Meta or secrets. stdout is
// aggregate-only so private evidence cannot enter a shared CI log by accident.
try {
  if (process.argv.length !== 3) throw new Error();
  const file = process.argv[2];
  if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error();
  const preview = previewLegacyRecruitment(JSON.parse(await readFile(file, 'utf8')));
  const { decisions, ...summary } = preview;
  console.log(JSON.stringify(summary));
} catch {
  console.error('Legacy preview unavailable; reconcile the local input.');
  process.exitCode = 1;
}
