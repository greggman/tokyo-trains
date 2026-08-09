/**
 * Fetch 国土数値情報 N02 鉄道データ — every rail line and station in Japan.
 *
 * Feeds two things: the all-lines network view (PLAN.md §2.4) and the
 * inter-station track centrelines that trains run along between complexes.
 */
import {readdir} from 'node:fs/promises';
import {DATASETS, fetchDataset} from './lib/ksj.ts';
import {ensureDir, RAW_N02} from './lib/paths.ts';
import {log} from './lib/http.ts';

async function main(): Promise<void> {
  await ensureDir(RAW_N02);
  const out = await fetchDataset(DATASETS.rail, RAW_N02);

  const files = await readdir(out);
  log('');
  log(`N02 extracted to ${out}`);
  for (const f of files.sort()) log(`  ${f}`);
}

await main();
