/**
 * Fetch the Shinjuku complex from OpenStreetMap via Overpass.
 *
 * The query is scoped by the *complex* bounding box, not a station node — the
 * thing we are modelling runs from Seibu-Shinjuku in the north to Busta in the
 * south and out to Shinjuku-sanchome in the east (docs/data-sources.md §0).
 *
 * Data is ODbL. Anything derived from it is a derived database; see §3.3.
 */
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ensureDir, RAW_OSM} from './lib/paths.ts';
import {log, bytes, sleep} from './lib/http.ts';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

export interface ComplexBbox {
  id: string;
  /** [south, west, north, east] — Overpass order. */
  bbox: [number, number, number, number];
  note: string;
}

export const COMPLEXES: ComplexBbox[] = [
  {
    id: 'shinjuku',
    bbox: [35.6835, 139.6935, 35.6975, 139.7095],
    note: 'Seibu-Shinjuku (N) to Busta (S), west exit to Shinjuku-sanchome (E)',
  },
  {
    id: 'shibuya',
    bbox: [35.654, 139.6975, 35.662, 139.706],
    note: 'Keio Inokashira (W) to Hikarie (E), Miyamasuzaka (N) to Stream (S)',
  },
  {
    id: 'tokyo',
    // The largest of the three by a wide margin: one continuous underground
    // walk runs Otemachi - Tokyo - Nijubashimae - Hibiya - Ginza -
    // Higashi-Ginza, about 2.4 km end to end.
    bbox: [35.6685, 139.7575, 35.6905, 139.772],
    note: 'Otemachi (N) to Higashi-Ginza (S), Hibiya (W) to Yaesu (E)',
  },
  {
    id: 'akasaka-mitsuke',
    bbox: [35.6715, 139.733, 35.682, 139.7485],
    note: 'Akasaka-Mitsuke, Nagatacho and Kokkai-gijidomae, joined underground',
  },
  {
    id: 'ikebukuro',
    bbox: [35.725, 139.706, 35.735, 139.718],
    note: 'JR, Tobu Tojo, Seibu Ikebukuro and three Metro lines',
  },
];

/**
 * Everything that could contribute to a station complex: the operators' boxes,
 * the passages between them, and the vertical circulation that ties levels
 * together. Buildings are excluded — PLATEAU models those far better.
 */
function query(bbox: [number, number, number, number]): string {
  const b = bbox.join(',');
  return `
[out:json][timeout:300];
(
  way["railway"~"^(platform|rail|subway|light_rail|narrow_gauge|tram)$"](${b});
  way["public_transport"~"^(platform|platform_edge)$"](${b});
  way["indoor"](${b});
  way["highway"~"^(footway|steps|corridor|elevator|pedestrian)$"](${b});
  way["level"](${b});
  way["tunnel"]["highway"](${b});
  node["railway"~"^(subway_entrance|station|halt|stop)$"](${b});
  node["entrance"](${b});
  node["public_transport"](${b});
  node["highway"="elevator"](${b});
  relation["type"="public_transport"](${b});
  relation["indoor"](${b});
  relation["building"="train_station"](${b});
);
out body;
>;
out skel qt;
`.trim();
}

async function fetchOverpass(body: string): Promise<string> {
  let lastError: unknown;
  for (const endpoint of ENDPOINTS) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'user-agent': 'tokyo-trains/0.0.1 (open data viewer)',
          },
          body: `data=${encodeURIComponent(body)}`,
        });
        // Overpass signals overload with 429/504 and expects patience.
        if (res.status === 429 || res.status === 504) {
          const wait = 5000 * attempt;
          log(`  ${endpoint} busy (${res.status}), waiting ${wait / 1000}s`);
          await sleep(wait);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      } catch (err) {
        lastError = err;
        log(`  ${endpoint} attempt ${attempt} failed: ${err}`);
        await sleep(2000 * attempt);
      }
    }
  }
  throw new Error(`all Overpass endpoints failed: ${lastError}`);
}

async function main(): Promise<void> {
  await ensureDir(RAW_OSM);

  for (const complex of COMPLEXES) {
    const [s, w, n, e] = complex.bbox;
    const spanNS = (n - s) * 111_000;
    const spanEW =
      (e - w) * 111_000 * Math.cos((((n + s) / 2) * Math.PI) / 180);
    log(`${complex.id} — ${complex.note}`);
    log(`  bbox ${spanEW.toFixed(0)} x ${spanNS.toFixed(0)} m`);

    const text = await fetchOverpass(query(complex.bbox));
    const path = join(RAW_OSM, `${complex.id}.json`);
    await writeFile(path, text, 'utf8');

    const data = JSON.parse(text) as {elements: unknown[]};
    log(`  ${data.elements.length} elements, ${bytes(text.length)} -> ${path}`);
  }

  log('');
  log('OpenStreetMap data © OpenStreetMap contributors, ODbL.');
}

await main();
