import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {mkdir} from 'node:fs/promises';

const here = dirname(fileURLToPath(import.meta.url));

/** Repo root, resolved from this file's location rather than cwd. */
export const ROOT = join(here, '..', '..');

export const DATA = join(ROOT, 'data');
export const RAW = join(DATA, 'raw');
export const CURATED = join(DATA, 'curated');
/** Generated asset bundles. Served directly: the repo root is the web root. */
export const ASSETS = join(ROOT, 'assets');

export const RAW_ODPT = join(RAW, 'odpt');
export const RAW_N02 = join(RAW, 'n02');
export const RAW_BASEMAP = join(RAW, 'basemap');
export const RAW_OSM = join(RAW, 'osm');
export const RAW_PLATEAU = join(RAW, 'plateau');

export async function ensureDir(path: string): Promise<string> {
  await mkdir(path, {recursive: true});
  return path;
}
