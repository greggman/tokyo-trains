/**
 * Fetch English station names for the whole Kanto view from OpenStreetMap.
 *
 * N02 names stations in Japanese only, and there is no general way to romanise a
 * Japanese place name from its characters: 日暮里 is Nippori, 御徒町 is Okachimachi,
 * and nothing in the kanji says so. Station readings have to come from a source
 * that records them.
 *
 * OSM does, as `name:en` on the station node, for essentially every station in
 * Tokyo. It is the same ODbL database the complex geometry comes from, so it adds
 * no new dependency and no new attribution.
 *
 * This deliberately fetches *only* station nodes across a wide box, unlike
 * fetch-osm.ts which fetches everything inside a narrow one. It is a small
 * response — a few thousand nodes — because the tag filter is doing the work.
 */
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ensureDir, RAW_OSM} from './lib/paths.ts';
import {log, bytes, sleep} from './lib/http.ts';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/** Matches VIEW in build-timetable.ts: south, west, north, east. */
const BBOX: [number, number, number, number] = [34.85, 138.85, 36.6, 141.0];

/**
 * Station nodes only.
 *
 * Deliberately not station *areas* as well. Adding `way["railway"="station"]`
 * over a box this size makes Overpass return 429 or 406 every time, and buys
 * almost nothing: 2143 of the 2166 station nodes in Kanto already carry
 * `name:en`, which is a 99% hit rate against a route network of ~1800 clustered
 * areas.
 *
 * Halts are included because small stops still get labelled once the camera is
 * close enough to warrant it.
 */
function query(): string {
  const b = BBOX.join(',');
  return `
[out:json][timeout:300];
node["railway"~"^(station|halt)$"](${b});
out body;
`;
}

async function main(): Promise<void> {
  await ensureDir(RAW_OSM);
  const body = query();

  // Overpass rate-limits by IP and both mirrors share the pressure, so a single
  // pass over the endpoint list routinely comes back all-429. Back off and go
  // round again rather than failing a build over a busy minute.
  const ATTEMPTS = 6;
  let lastError: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const endpoint = ENDPOINTS[attempt % ENDPOINTS.length]!;
    try {
      log(`fetching station names from ${new URL(endpoint).host}`);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          // Overpass answers 406 to a request without a recognisable client.
          'user-agent': 'tokyo-trains/0.0.1 (open data viewer)',
        },
        body: new URLSearchParams({data: body}),
      });
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      const text = await response.text();
      const parsed = JSON.parse(text) as {elements: unknown[]};
      const path = join(RAW_OSM, 'stations.json');
      await writeFile(path, text);
      log(`  ${parsed.elements.length} elements, ${bytes(text.length)}`);
      log(`  -> ${path}`);
      return;
    } catch (error) {
      lastError = error;
      log(`  failed: ${error instanceof Error ? error.message : error}`);
      const wait = 5000 * 2 ** attempt;
      log(`  retrying in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
  throw lastError;
}

await main();
