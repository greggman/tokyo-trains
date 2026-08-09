/**
 * Compact ODPT timetables plus per-railway route geometry into one `.stn`.
 *
 * The output is shaped so the browser can answer "where is train N at time t"
 * with no parsing and no allocation — see docs/architecture.md §6.
 */
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {geoToEnu} from '../src/core/geo.ts';
import {
  RAIL_JOIN,
  railJoinKey,
  hexToLinear,
  operatorColor,
} from './lib/rail-join.ts';
import {buildRoute, orderStationsAlongLine} from './lib/route-graph.ts';
import {writeStn, type PendingChunk} from './lib/stn-write.ts';
import {ensureDir, ASSETS, RAW_ODPT, RAW_N02} from './lib/paths.ts';
import {log, bytes} from './lib/http.ts';

/**
 * Service days start at 03:00 local. Toei publishes no service between 03:00 and
 * 05:00, so this boundary never splits a running train, and it makes a
 * post-midnight 00:30 departure sort after a 23:00 one instead of before it.
 */
const SERVICE_DAY_START_SEC = 3 * 3600;

/**
 * Geodetic extent to build lines for — the same Kanto window the basemap uses.
 */
const VIEW = {minLat: 34.85, maxLat: 36.6, minLon: 138.85, maxLon: 141.0};

/**
 * Synthetic service parameters for lines we hold no timetable for.
 *
 * These are FABRICATED. Only Toei publishes timetables on the key-free endpoint
 * (docs/data-sources.md §2.0), so every other line here is filled with a plausible
 * regular service so the network is not misleadingly empty. Each such railway is
 * flagged `synthetic` and the UI says so.
 *
 * Rather than materialising ~44,000 invented trains into the asset, only these
 * parameters are stored and the trains are enumerated at runtime. That keeps the
 * bundle small and makes the fabrication structural rather than a flag on data
 * that otherwise looks measured.
 */
const SYNTHETIC = {
  firstDepartSec: 5 * 3600 - SERVICE_DAY_START_SEC + 86400 * 0,
  lastDepartSec: 24 * 3600 - SERVICE_DAY_START_SEC,
  peakHeadwaySec: 240,
  offPeakHeadwaySec: 540,
  dwellSec: 30,
  /** Average including stops, m/s. ~50 km/h suits most Kanto commuter lines. */
  cruiseSpeed: 14,
  minRunSec: 60,
};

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

  const stationFc = JSON.parse(
    await readFile(
      join(RAW_N02, 'N02-25', 'N02-25_GML', 'UTF-8', 'N02-25_Station.geojson'),
      'utf8',
    ),
  ) as {features: Feature[]};

  const inView = (lon: number, lat: number) =>
    lat >= VIEW.minLat &&
    lat <= VIEW.maxLat &&
    lon >= VIEW.minLon &&
    lon <= VIEW.maxLon;

  // Every line in the Kanto window, not just the ones we hold timetables for.
  const segmentsByKey = new Map<string, Float32Array[]>();
  for (const f of fc.features) {
    if (f.geometry.type !== 'LineString') continue;
    const coords = f.geometry.coordinates;
    if (!coords.some(c => inView(c[0]!, c[1]!))) continue;

    const key = railJoinKey(
      f.properties['N02_004'] ?? '',
      f.properties['N02_003'] ?? '',
    );
    const flat = new Float32Array(coords.length * 2);
    for (let i = 0; i < coords.length; i++) {
      const e = geoToEnu(coords[i]![1]!, coords[i]![0]!);
      flat[i * 2] = e.x;
      flat[i * 2 + 1] = e.z;
    }
    const bucket = segmentsByKey.get(key);
    if (bucket) bucket.push(flat);
    else segmentsByKey.set(key, [flat]);
  }

  /** N02 models a station as a LineString along its platform; take the midpoint. */
  interface N02Station {
    id: string;
    name: string;
    x: number;
    z: number;
  }
  const stationsByKey = new Map<string, N02Station[]>();
  for (const f of stationFc.features) {
    if (f.geometry.type !== 'LineString') continue;
    const coords = f.geometry.coordinates;
    if (!coords.some(c => inView(c[0]!, c[1]!))) continue;

    let sx = 0;
    let sz = 0;
    for (const c of coords) {
      const e = geoToEnu(c[1]!, c[0]!);
      sx += e.x;
      sz += e.z;
    }
    const key = railJoinKey(
      f.properties['N02_004'] ?? '',
      f.properties['N02_003'] ?? '',
    );
    const name = f.properties['N02_005'] ?? '';
    const list = stationsByKey.get(key) ?? [];
    // N02 splits a station into one feature per platform group; merge by name so
    // a station does not appear three times in the running order.
    const existing = list.find(st => st.name === name);
    if (existing) continue;
    list.push({
      id: `n02:${key}:${name}`,
      name,
      x: sx / coords.length,
      z: sz / coords.length,
    });
    stationsByKey.set(key, list);
  }

  // --- Routes ----------------------------------------------------------------
  const routePoints: number[] = [];
  const routeStarts: number[] = [];
  const routeArcs: number[] = [];

  interface RailwayOut {
    id: string;
    label: string;
    labelEn: string;
    operator: string;
    color: [number, number, number];
    lengthM: number;
    /** True when the schedule is fabricated rather than published. */
    synthetic: boolean;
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

  const joinByKey = new Map(
    RAIL_JOIN.map(j => [railJoinKey(j.n02Operator, j.n02Line), j]),
  );

  let syntheticCount = 0;
  let skippedTooFewStations = 0;

  for (const [key, segments] of [...segmentsByKey].sort()) {
    const n02Stations = stationsByKey.get(key) ?? [];
    if (segments.length === 0 || n02Stations.length < 3) {
      skippedTooFewStations++;
      continue;
    }

    const join_ = joinByKey.get(key);
    const odptRailway = join_
      ? railways.find(r => r['owl:sameAs'] === join_.railway)
      : undefined;

    // Where ODPT gives us a published station order, use it; otherwise recover an
    // order from the track graph (see orderStationsAlongLine).
    let stationInputs: Array<{id: string; x: number; z: number; name: string}>;
    if (odptRailway) {
      const order = [...(odptRailway['odpt:stationOrder'] ?? [])].sort(
        (a, b) => a['odpt:index'] - b['odpt:index'],
      );
      stationInputs = order
        .map(o => {
          const st = stationById.get(o['odpt:station']);
          if (
            !st ||
            st['geo:lat'] === undefined ||
            st['geo:long'] === undefined
          ) {
            return null;
          }
          const e = geoToEnu(st['geo:lat'], st['geo:long']);
          return {
            id: st['owl:sameAs'],
            x: e.x,
            z: e.z,
            name: st['odpt:stationTitle']?.ja ?? st['dc:title'] ?? '',
          };
        })
        .filter(
          (st): st is {id: string; x: number; z: number; name: string} =>
            st !== null,
        );
    } else {
      stationInputs = orderStationsAlongLine(segments, n02Stations);
    }
    if (stationInputs.length < 3) {
      skippedTooFewStations++;
      continue;
    }

    const route = buildRoute(segments, stationInputs);
    if (route.lengthM < 500) {
      skippedTooFewStations++;
      continue;
    }

    const [operatorName, lineName] = key.split(' ');
    const id = join_?.railway ?? `n02:${key}`;
    const synthetic = !odptRailway;
    if (synthetic) syntheticCount++;

    railwayIndex.set(id, railwayOut.length);
    routeStarts.push(routePoints.length / 2);
    for (let i = 0; i < route.points.length; i++) {
      routePoints.push(route.points[i]!);
    }
    for (let i = 0; i < route.arcs.length; i++) routeArcs.push(route.arcs[i]!);

    railwayOut.push({
      id,
      label: odptRailway?.['odpt:railwayTitle']?.ja ?? lineName ?? key,
      labelEn: odptRailway?.['odpt:railwayTitle']?.en ?? '',
      operator: operatorName ?? '',
      color: hexToLinear(
        odptRailway?.['odpt:color'] ??
          join_?.color ??
          operatorColor(operatorName ?? ''),
      ),
      lengthM: route.lengthM,
      synthetic,
      stations: route.stations.map((rs, i) => {
        const st = stationById.get(rs.id);
        return {
          id: rs.id,
          title:
            st?.['odpt:stationTitle']?.ja ?? stationInputs[i]?.name ?? rs.id,
          titleEn: st?.['odpt:stationTitle']?.en ?? '',
          code: st?.['odpt:stationCode'] ?? '',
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
      railways: railwayOut.map(r => ({
        ...r,
        // Synthetic lines carry the parameters a train generator needs instead of
        // materialised trains: run times per inter-station hop, plus service span
        // and headway. See the SYNTHETIC block above for why.
        service: r.synthetic
          ? {
              firstDepartSec: SYNTHETIC.firstDepartSec,
              lastDepartSec: SYNTHETIC.lastDepartSec,
              peakHeadwaySec: SYNTHETIC.peakHeadwaySec,
              offPeakHeadwaySec: SYNTHETIC.offPeakHeadwaySec,
              dwellSec: SYNTHETIC.dwellSec,
              runSec: r.stations
                .slice(1)
                .map((st, i) =>
                  Math.max(
                    SYNTHETIC.minRunSec,
                    Math.round(
                      (st.arc - r.stations[i]!.arc) / SYNTHETIC.cruiseSpeed,
                    ),
                  ),
                ),
            }
          : null,
      })),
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
  const published = railwayOut.length - syntheticCount;
  log(
    `  ${railwayOut.length} railways (${published} published, ${syntheticCount} synthetic)`,
  );
  log(
    `  ${trainRailway.length} real trains, ${stopStation.length} stops, ${bytes(size)}`,
  );
  log(
    `  ${skippedTooFewStations} lines skipped (too few stations or too short)`,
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
