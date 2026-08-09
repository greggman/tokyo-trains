/**
 * 国土数値情報 (National Land Numerical Information) download helpers.
 *
 * MLIT versions each dataset independently and the version in the URL is the data
 * vintage, not a release counter — so N02 is at -25 while the coastline is frozen
 * at -06. There is no discoverable index, so every URL below was probed by hand;
 * re-probe before bumping a version.
 */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {download, log} from './http.ts';
import {ensureDir} from './paths.ts';

const execFileAsync = promisify(execFile);

const KSJ_BASE = 'https://nlftp.mlit.go.jp/ksj/gml/data';

/** Prefecture codes covering the Kanto view. Tokyo is 13. */
export const KANTO_PREFECTURES = [
  '08',
  '09',
  '10',
  '11',
  '12',
  '13',
  '14',
  '19',
];

export interface KsjDataset {
  /** Dataset identifier, e.g. 'N02'. */
  id: string;
  /** Versioned directory segment, e.g. 'N02-25'. */
  version: string;
  /** Whether the archive is split per prefecture. */
  perPrefecture: boolean;
  description: string;
}

export const DATASETS = {
  rail: {
    id: 'N02',
    version: 'N02-25',
    perPrefecture: false,
    description: '鉄道データ — every rail line and station in Japan',
  },
  coastline: {
    id: 'C23',
    version: 'C23-06',
    perPrefecture: true,
    description:
      '海岸線データ — coastline (vintage 2006; fine for a silhouette)',
  },
  rivers: {
    id: 'W05',
    version: 'W05-08',
    perPrefecture: true,
    description: '河川データ — rivers',
  },
  lakes: {
    id: 'W09',
    version: 'W09-05',
    perPrefecture: false,
    description: '湖沼データ — lakes',
  },
} as const satisfies Record<string, KsjDataset>;

function archiveUrl(ds: KsjDataset, prefecture?: string): string {
  const name = prefecture
    ? `${ds.version}_${prefecture}_GML.zip`
    : `${ds.version}_GML.zip`;
  return `${KSJ_BASE}/${ds.id}/${ds.version}/${name}`;
}

let unzipChecked = false;

async function assertUnzip(): Promise<void> {
  if (unzipChecked) return;
  try {
    await execFileAsync('unzip', ['-v']);
    unzipChecked = true;
  } catch {
    throw new Error(
      '`unzip` is required to extract KSJ archives but was not found on PATH',
    );
  }
}

/**
 * Download and extract one dataset. Extraction is skipped when the destination
 * already holds files, so re-running is cheap.
 */
export async function fetchDataset(
  ds: KsjDataset,
  destRoot: string,
  prefectures: string[] = [],
): Promise<string> {
  await assertUnzip();

  const zipDir = await ensureDir(join(destRoot, '_zip'));
  const outDir = await ensureDir(join(destRoot, ds.version));

  log(`${ds.id} — ${ds.description}`);

  const targets = ds.perPrefecture ? prefectures : [undefined];
  const absent: string[] = [];

  for (const pref of targets) {
    // Per-prefecture archives are legitimately missing where the feature does not
    // occur — there is no coastline in a landlocked prefecture. Only a
    // nationwide archive going missing is an actual failure.
    const zip = await download(archiveUrl(ds, pref), zipDir, {
      optional: ds.perPrefecture,
    });
    if (!zip) {
      if (pref) absent.push(pref);
      continue;
    }
    const marker = pref ? `${ds.version}_${pref}` : ds.version;
    const already = (await readdir(outDir)).some(f => f.startsWith(marker));
    if (already) continue;
    await execFileAsync('unzip', ['-o', '-q', zip, '-d', outDir]);
  }

  if (absent.length > 0) {
    log(`  no ${ds.id} data published for prefectures: ${absent.join(', ')}`);
  }

  return outDir;
}
