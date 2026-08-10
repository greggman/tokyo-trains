/**
 * Fetch English line and operator names from OpenStreetMap.
 *
 * N02 names railways and their operators in Japanese only, and ODPT gives us
 * English titles for the six Toei lines and nothing else — so a language toggle
 * built on what we had would have shown a legend that was English for Toei and
 * Japanese for the other 141, which is worse than either language alone.
 *
 * OSM tags `name:en` and `operator:en` on the rail ways themselves. Route
 * *relations* would be the tidier source, but Overpass answers 504 to any
 * relation query over an area this size — evaluating relation membership across
 * Kanto is far more work than filtering ways by a tag. Ways carry the same two
 * tags and the query is bounded by `["name:en"]`, so most of the network is
 * skipped server-side.
 *
 * Even so it has to be **tiled**: the whole box in one request times out at both
 * mirrors. Only tags are requested — no geometry — so the responses stay small.
 *
 * Tiles are fetched strictly one at a time. Overpass allows about two concurrent
 * requests per client and answers 429 to the rest, so firing sixteen at once
 * returns one tile and fifteen rejections — slower than doing it in order.
 *
 * Expect this to take several minutes and to see 429s and 504s along the way.
 * Tiles are cached to disk as they succeed, so a re-run picks up where the last
 * one stopped rather than starting over.
 */
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ensureDir, RAW_OSM} from './lib/paths.ts';
import {log, bytes, sleep} from './lib/http.ts';

const ENDPOINTS = [
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

/** Matches VIEW in build-timetable.ts: south, west, north, east. */
const BBOX: [number, number, number, number] = [34.85, 138.85, 36.6, 141.0];

/** Tiles per axis. Four is enough; the whole box in one request times out. */
const TILES = 4;

interface Way {
  tags?: Record<string, string>;
}

function query(south: number, west: number, north: number, east: number) {
  return `
[out:json][timeout:240];
way["railway"~"^(rail|subway|light_rail|monorail|tram|narrow_gauge)$"]["name:en"](${south},${west},${north},${east});
out tags;
`;
}

/** Give up on one request well before Overpass's own timeout. */
const REQUEST_TIMEOUT_MS = 240_000;
const ATTEMPTS = 8;
/**
 * Cap the backoff. Doubling without a ceiling meant that a mirror being down —
 * which is common — put the run to sleep for tens of minutes with nothing on
 * screen to say so.
 */
const MAX_BACKOFF_MS = 60_000;

async function fetchTile(body: string, label: string): Promise<Way[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const endpoint = ENDPOINTS[attempt % ENDPOINTS.length]!;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          // Overpass answers 406 to a request without a recognisable client.
          'user-agent': 'tokyo-trains/0.0.1 (open data viewer)',
        },
        body: new URLSearchParams({data: body}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      const parsed = JSON.parse(await response.text()) as {elements: Way[]};
      return parsed.elements;
    } catch (error) {
      lastError = error;
      const wait = Math.min(MAX_BACKOFF_MS, 4000 * 2 ** attempt);
      log(
        `  ${label} failed (${error}); retrying in ${Math.round(wait / 1000)}s`,
      );
      await sleep(wait);
    }
  }
  throw lastError;
}

async function main(): Promise<void> {
  await ensureDir(RAW_OSM);
  const [south, west, north, east] = BBOX;
  const dLat = (north - south) / TILES;
  const dLon = (east - west) / TILES;

  // Keyed so the same line arriving from several tiles collapses to one record.
  const byKey = new Map<string, Record<string, string>>();

  for (let row = 0; row < TILES; row++) {
    for (let col = 0; col < TILES; col++) {
      const s = south + row * dLat;
      const w = west + col * dLon;
      const label = `tile ${row},${col}`;
      const cache = join(RAW_OSM, `lines-${row}${col}.json`);

      // Cached per tile so a run interrupted by a mirror outage resumes rather
      // than repeating the tiles that already succeeded.
      let ways: Way[];
      try {
        ways = JSON.parse(await readFile(cache, 'utf8')) as Way[];
        log(`  ${label}: cached`);
      } catch {
        ways = await fetchTile(query(s, w, s + dLat, w + dLon), label);
        await writeFile(cache, JSON.stringify(ways));
      }
      let added = 0;
      for (const way of ways) {
        const tags = way.tags ?? {};
        const name = tags['name'];
        const nameEn = tags['name:en'];
        if (!name || !nameEn) continue;
        const key = `${tags['operator'] ?? ''}|${name}`;
        if (!byKey.has(key)) {
          added++;
          byKey.set(key, {
            name,
            nameEn,
            operator: tags['operator'] ?? '',
            operatorEn: tags['operator:en'] ?? '',
          });
        }
      }
      log(`  ${label}: ${ways.length} ways, ${added} new lines`);
      // Be a polite client: these are free services run by other people.
      await sleep(1500);
    }
  }

  const out = [...byKey.values()].sort((a, b) =>
    (a.operator ?? '').localeCompare(b.operator ?? ''),
  );
  const text = JSON.stringify(out, null, 1);
  const path = join(RAW_OSM, 'lines.json');
  await writeFile(path, text);
  log(`  ${out.length} distinct lines, ${bytes(text.length)}`);
  log(`  -> ${path}`);
}

await main();
