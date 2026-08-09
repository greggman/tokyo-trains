/**
 * Fetch the land/water backdrop for the zoomed-out network view: coastline,
 * rivers and lakes across the Kanto prefectures.
 *
 * We use KSJ C23 rather than the OSM land polygons named in docs/data-sources.md
 * §5.5 — the OSM set is a single ~700 MB global download, while C23 is a few MB
 * per prefecture. For a simplified silhouette the 2006 vintage is not a real
 * limitation. Revisit if Tokyo Bay landfill ever shows up as visibly wrong.
 */
import {DATASETS, KANTO_PREFECTURES, fetchDataset} from './lib/ksj.ts';
import {ensureDir, RAW_BASEMAP} from './lib/paths.ts';
import {log} from './lib/http.ts';

async function main(): Promise<void> {
  await ensureDir(RAW_BASEMAP);

  for (const ds of [DATASETS.coastline, DATASETS.rivers, DATASETS.lakes]) {
    await fetchDataset(ds, RAW_BASEMAP, KANTO_PREFECTURES);
    log('');
  }

  log(`Basemap sources extracted under ${RAW_BASEMAP}`);
}

await main();
