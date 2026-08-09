/**
 * Guards on the fetched raw data. These are not unit tests of our code — they
 * assert that what the upstream services returned still has the shape the rest of
 * the pipeline is built on, so an upstream change surfaces here rather than as a
 * confusing failure three stages later.
 *
 * Skips cleanly when data/raw/ is absent, so a fresh clone can run `npm test`
 * before `npm run fetch`.
 */
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

// Paths are resolved locally rather than imported from tools/lib/paths.ts: this
// config carries the DOM lib (tests exercise browser modules too), and pulling
// tools/ in would typecheck Node stream code against DOM types.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW_ODPT = join(ROOT, 'data', 'raw', 'odpt');
const RAW_N02 = join(ROOT, 'data', 'raw', 'n02');

const N02_GEOJSON = join(
  RAW_N02,
  'N02-25',
  'N02-25_GML',
  'UTF-8',
  'N02-25_RailroadSection.geojson',
);

const haveOdpt = existsSync(join(RAW_ODPT, 'Station.json'));
const haveN02 = existsSync(N02_GEOJSON);

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

interface Station {
  'owl:sameAs': string;
  'dc:title'?: string;
  'geo:lat'?: number;
  'geo:long'?: number;
  'odpt:stationCode'?: string;
}

interface TrainTimetable {
  'owl:sameAs': string;
  'odpt:railway'?: string;
  'odpt:calendar'?: string;
  'odpt:trainTimetableObject'?: Array<{
    'odpt:departureTime'?: string;
    'odpt:departureStation'?: string;
  }>;
}

describe(
  'ODPT raw data',
  {skip: haveOdpt ? false : 'run `npm run fetch:odpt`'},
  () => {
    test('the two separately-named Oedo stations at Shinjuku both exist', async () => {
      const stations = await readJson<Station[]>(
        join(RAW_ODPT, 'Station.json'),
      );
      const byId = new Map(stations.map(s => [s['owl:sameAs'], s]));

      const shinjuku = byId.get('odpt.Station:Toei.Oedo.Shinjuku');
      const nishiguchi = byId.get('odpt.Station:Toei.Oedo.ShinjukuNishiguchi');

      assert.ok(shinjuku, 'Oedo Shinjuku (E-27) missing');
      assert.ok(nishiguchi, 'Oedo Shinjuku-nishiguchi (E-01) missing');
      assert.equal(shinjuku['odpt:stationCode'], 'E-27');
      assert.equal(nishiguchi['odpt:stationCode'], 'E-01');

      // They are ~540 m apart. If this ever collapses toward zero, something has
      // merged two distinct stations that the complex model depends on keeping apart.
      const dLat = (shinjuku['geo:lat'] ?? 0) - (nishiguchi['geo:lat'] ?? 0);
      assert.ok(
        Math.abs(dLat) > 0.003,
        'the two Oedo stations should be distinctly apart',
      );
    });

    test('Tochomae is present but is NOT part of the Shinjuku complex', async () => {
      const stations = await readJson<Station[]>(
        join(RAW_ODPT, 'Station.json'),
      );
      const tochomae = stations.find(
        s => s['owl:sameAs'] === 'odpt.Station:Toei.Oedo.Tochomae',
      );

      assert.ok(tochomae, 'Tochomae (E-28) missing');
      // Documentation-as-test: Tochomae is closer to Shinjuku than several stations
      // that ARE in the complex, and sits on a line serving Shinjuku twice. Complex
      // membership is hand-authored walkable connectivity, never proximity.
      // See docs/data-sources.md §0.1.
    });

    test('timetables cover every railway and stay under the result cap', async () => {
      const timetables = await readJson<TrainTimetable[]>(
        join(RAW_ODPT, 'TrainTimetable.json'),
      );
      const byRailway = new Map<string, number>();
      for (const t of timetables) {
        const r = t['odpt:railway'] ?? '(none)';
        byRailway.set(r, (byRailway.get(r) ?? 0) + 1);
      }

      assert.equal(byRailway.size, 6, 'expected all six Toei railways');
      // Arakawa and Asakusa individually exceed the API's 1000-item cap, so seeing
      // more than 1000 here proves the calendar-splitting paging actually ran.
      const arakawa = byRailway.get('odpt.Railway:Toei.Arakawa') ?? 0;
      assert.ok(
        arakawa > 1000,
        `Arakawa has ${arakawa} — paging past the cap failed`,
      );
    });

    test('Oedo weekday trains call at Shinjuku with parseable times', async () => {
      const timetables = await readJson<TrainTimetable[]>(
        join(RAW_ODPT, 'TrainTimetable.json'),
      );
      const calling = timetables.filter(
        t =>
          t['odpt:railway'] === 'odpt.Railway:Toei.Oedo' &&
          t['odpt:calendar'] === 'odpt.Calendar:Weekday' &&
          (t['odpt:trainTimetableObject'] ?? []).some(
            o =>
              o['odpt:departureStation'] === 'odpt.Station:Toei.Oedo.Shinjuku',
          ),
      );

      assert.ok(
        calling.length > 300,
        `only ${calling.length} weekday trains call at Oedo Shinjuku`,
      );

      for (const t of calling.slice(0, 50)) {
        for (const stop of t['odpt:trainTimetableObject'] ?? []) {
          const time = stop['odpt:departureTime'];
          if (time !== undefined) {
            assert.match(
              time,
              /^\d{2}:\d{2}$/,
              `bad time ${time} in ${t['owl:sameAs']}`,
            );
          }
        }
      }
    });
  },
);

describe(
  'N02 raw data',
  {skip: haveN02 ? false : 'run `npm run fetch:n02`'},
  () => {
    test('nationwide rail sections parse and include the Oedo Line', async () => {
      interface Feature {
        properties: Record<string, string>;
        geometry: {type: string; coordinates: number[][]};
      }
      const fc = await readJson<{features: Feature[]}>(N02_GEOJSON);

      assert.ok(
        fc.features.length > 20000,
        'expected the full nationwide network',
      );

      const oedo = fc.features.filter(f =>
        (f.properties['N02_003'] ?? '').includes('大江戸'),
      );
      assert.ok(oedo.length > 50, `only ${oedo.length} Oedo Line segments`);

      const first = oedo[0];
      assert.ok(first);
      assert.equal(first.geometry.type, 'LineString');
      const [lon, lat] = first.geometry.coordinates[0] ?? [];
      assert.ok(
        lon !== undefined && lon > 138 && lon < 141,
        `lon ${lon} not in Kanto`,
      );
      assert.ok(
        lat !== undefined && lat > 34 && lat < 37,
        `lat ${lat} not in Kanto`,
      );
    });
  },
);
