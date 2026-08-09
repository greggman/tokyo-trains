/**
 * Compact ODPT timetables plus per-railway route geometry into one `.stn`.
 *
 * The output is shaped so the browser can answer "where is train N at time t"
 * with no parsing and no allocation — see docs/architecture.md §6.
 */
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {geoToEnu} from '../src/core/geo.ts';
import {RAIL_JOIN, railJoinKey, hexToLinear} from './lib/rail-join.ts';
import {buildRoute} from './lib/route-graph.ts';
import {writeStn, type PendingChunk} from './lib/stn-write.ts';
import {ensureDir, ASSETS, RAW_ODPT, RAW_N02} from './lib/paths.ts';
import {log, bytes} from './lib/http.ts';

/**
 * Service days start at 03:00 local. Toei publishes no service between 03:00 and
 * 05:00, so this boundary never splits a running train, and it makes a
 * post-midnight 00:30 departure sort after a 23:00 one instead of before it.
 */
const SERVICE_DAY_START_SEC = 3 * 3600;

interface OdptRailway {
  'owl:sameAs': string;
  'dc:title'?: string;
  'odpt:railwayTitle'?: {ja?: string; en?: string};
  'odpt:color'?: string;
  'odpt:stationOrder'?: Array<{'odpt:station': string; 'odpt:index': number}>;
}

interface OdptStation {
  'owl:sameAs': string;
  'dc:title'?: string;
  'odpt:stationTitle'?: {ja?: string; en?: string};
  'odpt:stationCode'?: string;
  'geo:lat'?: number;
  'geo:long'?: number;
}

interface OdptTrainTimetable {
  'owl:sameAs': string;
  'odpt:railway'?: string;
  'odpt:calendar'?: string;
  'odpt:railDirection'?: string;
  'odpt:trainNumber'?: string;
  'odpt:trainTimetableObject'?: Array<{
    'odpt:arrivalTime'?: string;
    'odpt:departureTime'?: string;
    'odpt:arrivalStation'?: string;
    'odpt:departureStation'?: string;
  }>;
}

/** "HH:MM" -> seconds since the 03:00 service-day start. */
function serviceSeconds(hhmm: string): number {
  const h = Number(hhmm.slice(0, 2));
  const m = Number(hhmm.slice(3, 5));
  const s = h * 3600 + m * 60 - SERVICE_DAY_START_SEC;
  return s < 0 ? s + 86400 : s;
}

async function readJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(join(RAW_ODPT, name), 'utf8')) as T;
}

async function main(): Promise<void> {
  await ensureDir(ASSETS);

  const railways = await readJson<OdptRailway[]>('Railway.json');
  const stations = await readJson<OdptStation[]>('Station.json');
  const timetables = await readJson<OdptTrainTimetable[]>(
    'TrainTimetable.json',
  );

  const stationById = new Map(stations.map(s => [s['owl:sameAs'], s]));

  // N02 geometry, grouped by the join key.
  interface Feature {
    properties: Record<string, string>;
    geometry: {type: string; coordinates: number[][]};
  }
  const fc = JSON.parse(
    await readFile(
      join(
        RAW_N02,
        'N02-25',
        'N02-25_GML',
        'UTF-8',
        'N02-25_RailroadSection.geojson',
      ),
      'utf8',
    ),
  ) as {features: Feature[]};

  const segmentsByKey = new Map<string, Float32Array[]>();
  for (const j of RAIL_JOIN) {
    segmentsByKey.set(railJoinKey(j.n02Operator, j.n02Line), []);
  }

  for (const f of fc.features) {
    if (f.geometry.type !== 'LineString') continue;
    const key = railJoinKey(
      f.properties['N02_004'] ?? '',
      f.properties['N02_003'] ?? '',
    );
    const bucket = segmentsByKey.get(key);
    if (!bucket) continue;
    const coords = f.geometry.coordinates;
    const flat = new Float32Array(coords.length * 2);
    for (let i = 0; i < coords.length; i++) {
      const e = geoToEnu(coords[i]![1]!, coords[i]![0]!);
      flat[i * 2] = e.x;
      flat[i * 2 + 1] = e.z;
    }
    bucket.push(flat);
  }

  // --- Routes ----------------------------------------------------------------
  const routePoints: number[] = [];
  const routeStarts: number[] = [];
  const routeArcs: number[] = [];

  interface RailwayOut {
    id: string;
    label: string;
    labelEn: string;
    color: [number, number, number];
    lengthM: number;
    stations: Array<{
      id: string;
      title: string;
      titleEn: string;
      code: string;
      arc: number;
    }>;
  }
  const railwayOut: RailwayOut[] = [];
  const railwayIndex = new Map<string, number>();

  for (const join_ of RAIL_JOIN) {
    const key = railJoinKey(join_.n02Operator, join_.n02Line);
    const segments = segmentsByKey.get(key);
    const railway = railways.find(r => r['owl:sameAs'] === join_.railway);
    if (!segments || segments.length === 0 || !railway) {
      log(`  ${join_.railway} — no geometry or no ODPT railway, skipped`);
      continue;
    }

    const order = [...(railway['odpt:stationOrder'] ?? [])].sort(
      (a, b) => a['odpt:index'] - b['odpt:index'],
    );
    const stationInputs = order
      .map(o => {
        const s = stationById.get(o['odpt:station']);
        if (!s || s['geo:lat'] === undefined || s['geo:long'] === undefined) {
          return null;
        }
        const e = geoToEnu(s['geo:lat'], s['geo:long']);
        return {id: s['owl:sameAs'], x: e.x, z: e.z};
      })
      .filter((s): s is {id: string; x: number; z: number} => s !== null);

    const route = buildRoute(segments, stationInputs);

    const worstSnap = Math.max(...route.stations.map(s => s.snapError));
    log(
      `  ${join_.railway.padEnd(34)} ${route.stations.length} stations, ` +
        `${(route.lengthM / 1000).toFixed(1)} km, worst snap ${worstSnap.toFixed(0)} m` +
        (route.gaps.length ? `, ${route.gaps.length} GAPS` : ''),
    );
    for (const [a, b] of route.gaps) {
      log(`      gap: ${a} -> ${b} (route jumps straight across)`);
    }

    railwayIndex.set(join_.railway, railwayOut.length);
    routeStarts.push(routePoints.length / 2);
    for (let i = 0; i < route.points.length; i++)
      routePoints.push(route.points[i]!);
    for (let i = 0; i < route.arcs.length; i++) routeArcs.push(route.arcs[i]!);

    railwayOut.push({
      id: join_.railway,
      label:
        railway['odpt:railwayTitle']?.ja ??
        railway['dc:title'] ??
        join_.railway,
      labelEn: railway['odpt:railwayTitle']?.en ?? '',
      color: hexToLinear(railway['odpt:color'] ?? join_.color),
      lengthM: route.lengthM,
      stations: route.stations.map(rs => {
        const s = stationById.get(rs.id);
        return {
          id: rs.id,
          title: s?.['odpt:stationTitle']?.ja ?? s?.['dc:title'] ?? rs.id,
          titleEn: s?.['odpt:stationTitle']?.en ?? '',
          code: s?.['odpt:stationCode'] ?? '',
          arc: rs.arc,
        };
      }),
    });
  }
  routeStarts.push(routePoints.length / 2);

  // --- Trains ----------------------------------------------------------------
  const calendarIds: string[] = [];
  const calendarIndex = new Map<string, number>();
  const directionIds: string[] = [];
  const directionIndex = new Map<string, number>();

  const indexOf = (list: string[], map: Map<string, number>, id: string) => {
    let i = map.get(id);
    if (i === undefined) {
      i = list.length;
      list.push(id);
      map.set(id, i);
    }
    return i;
  };

  /**
   * Station id -> every index it occupies in the route's station order. Usually
   * one, but a loop line visits its closure station twice.
   */
  const stationCandidates = railwayOut.map(r => {
    const map = new Map<string, number[]>();
    r.stations.forEach((s, i) => {
      const list = map.get(s.id);
      if (list) list.push(i);
      else map.set(s.id, [i]);
    });
    return map;
  });

  for (const [ri, map] of stationCandidates.entries()) {
    for (const [id, list] of map) {
      if (list.length > 1) {
        log(
          `  ${railwayOut[ri]!.id} visits ${id} ${list.length}x ` +
            `(arcs ${list.map(i => (railwayOut[ri]!.stations[i]!.arc / 1000).toFixed(1)).join(', ')} km)`,
        );
      }
    }
  }

  const trainStarts: number[] = [];
  const trainRailway: number[] = [];
  const trainCalendar: number[] = [];
  const trainDirection: number[] = [];
  const trainNumbers: string[] = [];

  // One entry per (station, arrive, depart) call.
  const stopStation: number[] = [];
  const stopArrive: number[] = [];
  const stopDepart: number[] = [];

  let skippedUnknownStation = 0;
  let degenerateRuns = 0;

  for (const t of timetables) {
    const rw = t['odpt:railway'];
    if (!rw) continue;
    const ri = railwayIndex.get(rw);
    if (ri === undefined) continue;

    const candidates = stationCandidates[ri]!;
    const arcs = railwayOut[ri]!.stations;

    const objects = t['odpt:trainTimetableObject'] ?? [];
    const start = stopStation.length;
    let ok = true;
    let previousArc: number | null = null;

    for (const o of objects) {
      const stationId = o['odpt:departureStation'] ?? o['odpt:arrivalStation'];
      if (!stationId) continue;
      const options = candidates.get(stationId);
      if (!options || options.length === 0) {
        ok = false;
        break;
      }

      // A station can appear more than once in station order — the Oedo Line is
      // a loop that opens and closes at Tochomae, so E-28 sits at both 0.0 km and
      // 28.4 km. Resolving the id to a single arc would turn the 0.8 km hop from
      // Shinjuku-nishiguchi into a 27.6 km leap across the map. Trains only ever
      // move to an adjacent stop, so picking the occurrence nearest the previous
      // one is both correct and enough.
      let si = options[0]!;
      if (options.length > 1 && previousArc !== null) {
        let best = Infinity;
        for (const option of options) {
          const d = Math.abs(arcs[option]!.arc - previousArc);
          if (d < best) {
            best = d;
            si = option;
          }
        }
      }

      const arriveStr = o['odpt:arrivalTime'] ?? o['odpt:departureTime']!;
      const departStr = o['odpt:departureTime'] ?? o['odpt:arrivalTime']!;
      stopStation.push(si);
      stopArrive.push(serviceSeconds(arriveStr));
      stopDepart.push(serviceSeconds(departStr));
      previousArc = arcs[si]!.arc;
    }

    // The first stop had no predecessor to disambiguate against, so fix it up
    // from its successor now that one exists.
    if (ok && stopStation.length - start >= 2) {
      const firstId = objects.find(
        o => o['odpt:departureStation'] ?? o['odpt:arrivalStation'],
      );
      const id =
        firstId?.['odpt:departureStation'] ?? firstId?.['odpt:arrivalStation'];
      const options = id ? candidates.get(id) : undefined;
      if (options && options.length > 1) {
        const nextArc = arcs[stopStation[start + 1]!]!.arc;
        let best = Infinity;
        let si = stopStation[start]!;
        for (const option of options) {
          const d = Math.abs(arcs[option]!.arc - nextArc);
          if (d < best) {
            best = d;
            si = option;
          }
        }
        stopStation[start] = si;
      }
    }

    if (!ok || stopStation.length - start < 2) {
      stopStation.length = start;
      stopArrive.length = start;
      stopDepart.length = start;
      skippedUnknownStation++;
      continue;
    }

    // ODPT publishes times to the minute. Where stops are closer together than
    // that — the Arakawa tram runs 460 m hops in well under a minute — a stop's
    // arrival can equal the previous stop's departure, leaving zero seconds to
    // cover real distance. Rather than teleport, let the train start moving
    // earlier and eat into its dwell, which is the part of a minute-rounded
    // schedule most likely to be fictional anyway.
    for (let i = start; i < stopStation.length - 1; i++) {
      if (stopArrive[i + 1]! > stopDepart[i]!) continue;

      // Leave earlier, up to this stop's own arrival.
      stopDepart[i] = Math.max(stopArrive[i]!, stopArrive[i + 1]! - 60);

      // Still nothing? Arrive later instead, up to the next stop's departure.
      if (stopArrive[i + 1]! <= stopDepart[i]!) {
        stopArrive[i + 1] = Math.min(stopDepart[i + 1]!, stopDepart[i]! + 60);
      }

      if (stopArrive[i + 1]! <= stopDepart[i]!) degenerateRuns++;
    }

    trainStarts.push(start);
    trainRailway.push(ri);
    trainCalendar.push(
      indexOf(calendarIds, calendarIndex, t['odpt:calendar'] ?? 'unknown'),
    );
    trainDirection.push(
      indexOf(
        directionIds,
        directionIndex,
        t['odpt:railDirection'] ?? 'unknown',
      ),
    );
    trainNumbers.push(t['odpt:trainNumber'] ?? '');
  }
  trainStarts.push(stopStation.length);

  // --- Pack ------------------------------------------------------------------
  const chunks: PendingChunk[] = [
    {name: 'routePoints', fmt: 'f32x2', data: Float32Array.from(routePoints)},
    {name: 'routeArcs', fmt: 'f32', data: Float32Array.from(routeArcs)},
    {name: 'routeStarts', fmt: 'u32', data: Uint32Array.from(routeStarts)},
    {name: 'trainStarts', fmt: 'u32', data: Uint32Array.from(trainStarts)},
    {name: 'trainRailway', fmt: 'u8', data: Uint8Array.from(trainRailway)},
    {name: 'trainCalendar', fmt: 'u8', data: Uint8Array.from(trainCalendar)},
    {name: 'trainDirection', fmt: 'u8', data: Uint8Array.from(trainDirection)},
    {name: 'stopStation', fmt: 'u16', data: Uint16Array.from(stopStation)},
    {name: 'stopArrive', fmt: 'u32', data: Uint32Array.from(stopArrive)},
    {name: 'stopDepart', fmt: 'u32', data: Uint32Array.from(stopDepart)},
  ];

  const outPath = join(ASSETS, 'timetables.stn');
  const size = await writeStn(
    outPath,
    {
      kind: 'timetables',
      serviceDayStartSec: SERVICE_DAY_START_SEC,
      railways: railwayOut,
      calendars: calendarIds,
      directions: directionIds,
      trainCount: trainRailway.length,
      stopCount: stopStation.length,
      trainNumbers,
      attribution: [
        '公共交通オープンデータセンター (CC BY 4.0)',
        '国土数値情報 N02 鉄道データ (国土交通省)',
      ],
    },
    chunks,
  );

  log('');
  log(`Wrote ${outPath}`);
  log(
    `  ${railwayOut.length} railways, ${trainRailway.length} trains, ` +
      `${stopStation.length} stops, ${bytes(size)}`,
  );
  if (skippedUnknownStation > 0) {
    log(
      `  ${skippedUnknownStation} trains skipped (station not in route order)`,
    );
  }
  if (degenerateRuns > 0) {
    log(
      `  ${degenerateRuns} runs still have zero scheduled travel time — both ` +
        'stops fall in the same published minute with no dwell to borrow.',
    );
  }
}

await main();
