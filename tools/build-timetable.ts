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
import {
  extractDepthHints,
  assignRouteHeights,
  matchDepthHints,
  lineKey,
  type DepthHint,
} from './lib/track-depth.ts';
import {writeStn, type PendingChunk} from './lib/stn-write.ts';
import {
  ensureDir,
  ASSETS,
  RAW_ODPT,
  RAW_N02,
  RAW_OSM,
  CURATED,
} from './lib/paths.ts';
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
/**
 * How track height is recovered. See tools/lib/track-depth.ts.
 *
 * `snapRadius` is generous because N02 and OSM disagree about where a line runs
 * by a few tens of metres; `ramp` is the arc distance over which a line returns
 * to the surface once OSM coverage runs out, long enough that a train is visibly
 * descending on approach rather than dropping through the floor.
 */
const DEPTH = {snapRadiusM: 90, rampM: 900};

const SYNTHETIC = {
  firstDepartSec: 5 * 3600 - SERVICE_DAY_START_SEC + 86400 * 0,
  lastDepartSec: 24 * 3600 - SERVICE_DAY_START_SEC,
  dwellSec: 30,
  minRunSec: 60,
};

/**
 * Service character from mean station spacing.
 *
 * A single headway for every fabricated line gave a rural branch the frequency
 * of a subway. 水郡線 runs roughly hourly over 132 km with 8.3 km between stops;
 * at a flat four-minute headway it carried **68 trains at once**, more than the
 * real Ōedo Line timetable puts on the map. That is what "too many dots" looks
 * like, and it was the same for every long JR line out of Tokyo.
 *
 * Spacing is the only signal in N02 that tracks how a line is actually operated.
 * Stations 1 km apart mean a metro, and metros run every few minutes; stations
 * 8 km apart mean a country line, and country lines run hourly. Speed follows
 * for the same reason — a train that stops every 8 km travels faster between
 * stops — and it matters twice over, because a slower trip leaves more trains
 * simultaneously in service.
 *
 * Anchors, against real published service:
 *
 *   spacing  headway (peak)  reality
 *   1.1 km   4 min           Ōedo Line, ~4 min
 *   2.1 km   9 min           Tobu Isesaki, ~6-10 min
 *   3.9 km   21 min          Jōban north of Toride, ~20-30 min
 *   8.3 km   40 min (capped) Suigun Line, ~60 min
 *
 * The known exception is the Shinkansen, which runs very frequently despite
 * 20 km+ spacing. Nothing in the geometry distinguishes it, and inventing a
 * name-based special case for two lines is not worth the precedent — they end
 * up sparser than reality, which is the safer direction for fabricated service.
 */
function syntheticService(lengthM: number, hops: number) {
  const spacingM = hops > 0 ? lengthM / hops : 1000;
  const factor = (spacingM / 1100) ** 1.3;
  const peak = Math.round(Math.min(2400, Math.max(240, 240 * factor)));
  return {
    peakHeadwaySec: peak,
    // Off-peak thins out proportionally, as it does on a real timetable.
    offPeakHeadwaySec: Math.round(Math.min(3600, peak * 2.25)),
    /**
     * Average including stops, m/s. Capped at 25 (90 km/h) — that is already
     * brisk for an all-stations service, and the trapezoidal profile peaks
     * meaningfully above the average to hit the scheduled time.
     */
    cruiseSpeed: Math.min(25, Math.max(11, 11 + (spacingM / 1000) * 3)),
  };
}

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

/**
 * Position on a railway's route at a given arc length. Mirrors the browser's
 * `sampleRoute`, so a station marker lands exactly where a train stops rather
 * than at the raw published coordinate, which can sit ~90 m off the track.
 */
function samplePolyline(
  points: number[],
  starts: number[],
  railway: {polylineStart: number; hasService: boolean},
  arc: number,
  arcs: number[],
): {x: number; z: number} | null {
  const polyline = railway.polylineStart;
  const start = starts[polyline];
  const end = starts[polyline + 1];
  if (start === undefined || end === undefined || end - start < 2) return null;

  let lo = start;
  let hi = end - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (arcs[mid]! <= arc) lo = mid;
    else hi = mid;
  }
  const a0 = arcs[lo]!;
  const a1 = arcs[hi]!;
  const span = a1 - a0;
  const f = span > 1e-6 ? Math.min(1, Math.max(0, (arc - a0) / span)) : 0;
  return {
    x: points[lo * 2]! + (points[hi * 2]! - points[lo * 2]!) * f,
    z: points[lo * 2 + 1]! + (points[hi * 2 + 1]! - points[lo * 2 + 1]!) * f,
  };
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

  /**
   * Split a lon/lat line into the runs that lie inside the view, projecting as we
   * go and carrying one point of overshoot at each end so track reaches the
   * boundary instead of stopping short of it.
   */
  const clipRun = (coords: number[][]): Float32Array[] => {
    const runs: Float32Array[] = [];
    let start = -1;
    const emit = (from: number, to: number) => {
      const lo = Math.max(0, from - 1);
      const hi = Math.min(coords.length - 1, to + 1);
      if (hi - lo + 1 < 2) return;
      const out = new Float32Array((hi - lo + 1) * 2);
      for (let i = lo; i <= hi; i++) {
        const e = geoToEnu(coords[i]![1]!, coords[i]![0]!);
        out[(i - lo) * 2] = e.x;
        out[(i - lo) * 2 + 1] = e.z;
      }
      runs.push(out);
    };
    for (let i = 0; i < coords.length; i++) {
      const ok = inView(coords[i]![0]!, coords[i]![1]!);
      if (ok && start < 0) start = i;
      else if (!ok && start >= 0) {
        emit(start, i - 1);
        start = -1;
      }
    }
    if (start >= 0) emit(start, coords.length - 1);
    return runs;
  };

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
    // Clip to the view rather than keeping whole features. N02 lines run the
    // length of the country: 東北線 reaches Aomori, and an unclipped route is
    // 478 km long. That produced a 9.5-hour synthetic trip, which in turn left
    // nearly every departure simultaneously in service — hundreds of trains
    // stacked on one corridor.
    const bucket = segmentsByKey.get(key) ?? [];
    for (const run of clipRun(coords)) bucket.push(run);
    if (bucket.length > 0) segmentsByKey.set(key, bucket);
  }

  /** N02 models a station as a LineString along its platform; take the midpoint. */
  interface N02Station {
    id: string;
    name: string;
    x: number;
    z: number;
  }
  const stationsByKey = new Map<string, N02Station[]>();
  const railwayKeys: string[] = [];
  for (const f of stationFc.features) {
    if (f.geometry.type !== 'LineString') continue;
    const coords = f.geometry.coordinates;
    if (!coords.some(c => inView(c[0]!, c[1]!))) continue;

    // Station centroid must itself be in view, or a line clipped at the boundary
    // still picks up stations far outside it.
    const midpoint = coords[coords.length >> 1]!;
    if (!inView(midpoint[0]!, midpoint[1]!)) continue;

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

  // --- English line and operator names ---------------------------------------
  //
  // N02 is Japanese-only and ODPT gives English titles for the six Toei lines
  // and nothing else, so a language toggle built on those alone would show a
  // legend that was English for Toei and Japanese for the other 141 — worse than
  // either language on its own. OSM tags `name:en` and `operator:en` on the rail
  // ways themselves; see tools/fetch-osm-lines.ts for why ways and not relations.
  interface OsmLine {
    name: string;
    nameEn: string;
    operator: string;
    operatorEn: string;
  }
  const osmLines: OsmLine[] = await readFile(
    join(RAW_OSM, 'lines.json'),
    'utf8',
  )
    .then(text => JSON.parse(text) as OsmLine[])
    .catch(() => {
      log(
        '  no OSM line names — run `npm run fetch:lines`; legend stays 日本語',
      );
      return [] as OsmLine[];
    });

  /**
   * Normalise an operator name for comparison. OSM writes the same company as
   * 京成電鉄, "京成電鉄 (Keisei Electric Railway)" or nothing at all.
   */
  const operatorKey = (name: string) =>
    name
      .replace(/[（(].*?[）)]/g, '')
      .replace(/株式会社/g, '')
      .replace(/\s+/g, '')
      .trim();

  /**
   * The bare company name, without its corporate suffix: 京成電鉄 -> 京成.
   *
   * OSM usually prefixes the line name with this — 京成千原線 where N02 says
   * 千原線 — so it is what lets the two be matched at all.
   */
  const operatorShort = (name: string) =>
    operatorKey(name).replace(
      /(電気鉄道|旅客鉄道|高速鉄道|新都市鉄道|都市モノレール|モノレール|地下鉄|電鉄|鉄道|鐵道|交通局|交通)$/,
      '',
    );

  // Hand-authored names for what OSM does not carry. Kept as a fallback rather
  // than an override so the open data stays the source of record.
  const curatedNames = JSON.parse(
    await readFile(join(CURATED, 'names-en.json'), 'utf8'),
  ) as {operators: Record<string, string>; lines: Record<string, string>};
  const curatedUsed = new Set<string>();

  const englishFor = (
    operator: string,
    line: string,
  ): {label: string; operator: string} => {
    const wantLine = lineKey(line);
    const wantOperator = operatorKey(operator);
    const shortOperator = operatorShort(operator);

    // Restrict to this company first. Line names repeat across operators — both
    // Toei and Seibu run a 新宿線, three companies run a 本線 — so an
    // operator-blind match is a coin flip on exactly the ambiguous cases.
    const mine = osmLines.filter(candidate => {
      const theirs = operatorKey(candidate.operator);
      if (theirs && wantOperator) {
        if (theirs.includes(wantOperator) || wantOperator.includes(theirs)) {
          return true;
        }
      }
      // OSM often leaves `operator` off but writes it into the line name.
      return (
        shortOperator.length >= 2 && candidate.name.includes(shortOperator)
      );
    });

    const exact = mine.find(candidate => lineKey(candidate.name) === wantLine);
    // Otherwise accept OSM's operator-prefixed form: 京成千原線 for 千原線. A
    // one-character name cannot identify anything, and `lineKey` reduces
    // "1号線" to nothing at all, so those never match.
    const suffix =
      wantLine.length >= 2
        ? mine.find(candidate => {
            const theirs = lineKey(candidate.name);
            return theirs.endsWith(wantLine) || wantLine.endsWith(theirs);
          })
        : undefined;
    const chosen = exact ?? suffix ?? (mine.length === 1 ? mine[0] : undefined);

    const curatedLine = curatedNames.lines[`${operator}|${line}`];
    const curatedOperator = curatedNames.operators[operator];
    if (curatedLine) curatedUsed.add(`lines|${operator}|${line}`);
    if (curatedOperator) curatedUsed.add(`operators|${operator}`);

    // Curated first. It is twenty-odd hand-checked entries written precisely
    // because the open data was unusable here — OSM gives 東京都 as "Bureau of
    // Transportation, Tokyo Metropolitan Government", which is correct and will
    // not fit in a legend column that also has to hold a line name.
    //
    // `||` rather than `??` throughout: OSM records an absent operator as an
    // empty string, and `??` treats that as a value, so the fallback never fired
    // for the eighteen operators that needed it.
    return {
      label: curatedLine || chosen?.nameEn || '',
      operator:
        curatedOperator ||
        osmLines.find(
          candidate =>
            candidate.operatorEn &&
            operatorKey(candidate.operator) === wantOperator,
        )?.operatorEn ||
        chosen?.operatorEn ||
        '',
    };
  };

  // --- Borrowed geometry -----------------------------------------------------
  //
  // N02 records infrastructure, and JR's legal line designations do not match
  // the services that run on them. The Yamanote Line legally ends at Tabata and
  // Shinagawa; the rest of the circle its trains run is the Tohoku and Tokaido
  // main lines, so selecting 山手線 drew half a loop. See
  // data/curated/line-extensions.json.
  interface Extension {
    alsoUses: string[];
    /** [south, west, north, east] — bounds the borrowing. */
    within: [number, number, number, number];
    stations: string[];
    /**
     * Lines whose track this one should keep off where it can.
     *
     * Two services down one corridor otherwise snap to the same alignment and
     * draw stacked on top of each other. Named lines are built first so their
     * track is already claimed. See RouteOptions.avoid.
     */
    avoids?: string[];
    /** For a service N02 has no record of at all, its colour and English name. */
    color?: string;
    labelEn?: string;
  }
  const extensions = (
    JSON.parse(
      await readFile(join(CURATED, 'line-extensions.json'), 'utf8'),
    ) as {lines: Record<string, Extension>}
  ).lines;

  for (const [key, ext] of Object.entries(extensions)) {
    const [south, west, north, east] = ext.within;
    const min = geoToEnu(south, west);
    const max = geoToEnu(north, east);
    const inside = (x: number, z: number) =>
      x >= Math.min(min.x, max.x) &&
      x <= Math.max(min.x, max.x) &&
      z >= Math.min(min.z, max.z) &&
      z <= Math.max(min.z, max.z);

    const wanted = new Set(ext.stations);
    const segments = segmentsByKey.get(key) ?? [];
    const stations = stationsByKey.get(key) ?? [];
    const haveStation = new Set(stations.map(st => st.name));
    let borrowedRuns = 0;
    let borrowedStations = 0;

    for (const source of ext.alsoUses) {
      for (const run of segmentsByKey.get(source) ?? []) {
        // Whole runs, kept only where every point is inside: a run that leaves
        // the loop would drag the route out along the main line.
        let allInside = true;
        for (let i = 0; i < run.length; i += 2) {
          if (!inside(run[i]!, run[i + 1]!)) {
            allInside = false;
            break;
          }
        }
        if (!allInside) continue;
        segments.push(run);
        borrowedRuns++;
      }
      for (const station of stationsByKey.get(source) ?? []) {
        if (!wanted.has(station.name) || haveStation.has(station.name))
          continue;
        if (!inside(station.x, station.z)) continue;
        stations.push(station);
        haveStation.add(station.name);
        borrowedStations++;
      }
    }

    segmentsByKey.set(key, segments);
    stationsByKey.set(key, stations);
    log(
      `  ${key} borrows ${borrowedRuns} track runs and ` +
        `${borrowedStations} stations from ${ext.alsoUses.length} other lines`,
    );
  }

  // --- Track heights ---------------------------------------------------------
  const levels = JSON.parse(
    await readFile(join(CURATED, 'levels.json'), 'utf8'),
  ) as {
    default: {metresPerLevelBelow: number; metresPerLevelAbove: number};
  };

  const depthHints = new Map<string, DepthHint[]>();
  let complexesWithDepth = 0;
  // Every modelled complex contributes depth hints, so a line dives to the right
  // platform wherever we have a model for it.
  for (const complexId of [
    'shinjuku',
    'shibuya',
    'tokyo',
    'akasaka-mitsuke',
    'ikebukuro',
  ]) {
    let osm: {elements: never[]};
    try {
      osm = JSON.parse(
        await readFile(join(RAW_OSM, `${complexId}.json`), 'utf8'),
      ) as {elements: never[]};
    } catch {
      log(`  no OSM data for ${complexId}; its lines stay at ground level`);
      continue;
    }
    complexesWithDepth++;
    for (const [name, hints] of extractDepthHints(
      osm,
      levels.default.metresPerLevelBelow,
      levels.default.metresPerLevelAbove,
    )) {
      const existing = depthHints.get(name);
      if (existing) existing.push(...hints);
      else depthHints.set(name, hints);
    }
  }
  log(
    `  depth hints from ${complexesWithDepth} complex(es): ` +
      `${depthHints.size} named lines, ` +
      `${[...depthHints.values()].reduce((n, h) => n + h.length, 0)} points`,
  );

  // --- Routes ----------------------------------------------------------------
  const routePoints: number[] = [];
  const routeY: number[] = [];
  const routeStarts: number[] = [];
  const routeArcs: number[] = [];

  interface RailwayOut {
    id: string;
    isLoop: boolean;
    label: string;
    labelEn: string;
    operatorEn: string;
    operator: string;
    color: [number, number, number];
    lengthM: number;
    /** True when the schedule is fabricated rather than published. */
    synthetic: boolean;
    /** False when the running order could not be trusted; track only, no trains. */
    hasService: boolean;
    polylineStart: number;
    polylineCount: number;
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
  const rejectedOrdering: string[] = [];
  const routeGaps: string[] = [];
  const loopLines: string[] = [];
  const depthApplied: string[] = [];
  const lineNameOf = (key: string) => key.split(' ').slice(1).join(' ') || key;

  // Track each line ends up occupying, so a service sharing a corridor can be
  // routed onto the alignment beside it rather than on top of it.
  const claimedTrack = new Map<string, Set<string>>();

  // A line that avoids another has to be built after it. Rank by how deep its
  // chain of avoidances goes; ties keep the old alphabetical order.
  const avoidDepth = new Map<string, number>();
  const depthOf = (key: string, seen: Set<string> = new Set()): number => {
    const cached = avoidDepth.get(key);
    if (cached !== undefined) return cached;
    if (seen.has(key)) return 0;
    seen.add(key);
    const deps = extensions[key]?.avoids ?? [];
    const d = deps.reduce((m, dep) => Math.max(m, depthOf(dep, seen) + 1), 0);
    avoidDepth.set(key, d);
    return d;
  };

  const buildOrder = [...segmentsByKey].sort(
    (a, b) => depthOf(a[0]) - depthOf(b[0]) || (a[0] < b[0] ? -1 : 1),
  );

  for (const [key, segments] of buildOrder) {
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
    } else if (extensions[key]) {
      // A curated order, because a curated one is the only order that works
      // here. The borrowed corridor carries four or five railways on parallel
      // tracks, so ordering the stations from the track graph zigzags between
      // them: the Yamanote came out 241 km long, seven times its real length,
      // visiting Meguro, Gotanda, Ebisu, Osaki, Shibuya, Shinagawa in that
      // sequence. If we are authoring which track a service uses, we may as
      // well author the order it uses it in.
      const order = extensions[key]!.stations;
      const byName = new Map(n02Stations.map(st => [st.name, st]));
      stationInputs = order
        .map(name => byName.get(name))
        .filter((st): st is (typeof n02Stations)[number] => st !== undefined);
      const missing = n02Stations.length - stationInputs.length;
      if (missing > 0) {
        log(`    ${key}: ${missing} stations are not in the curated order`);
      }
    } else {
      stationInputs = orderStationsAlongLine(segments, n02Stations);
    }
    if (stationInputs.length < 3) {
      skippedTooFewStations++;
      continue;
    }

    const avoid = new Set<string>();
    for (const other of extensions[key]?.avoids ?? []) {
      for (const k of claimedTrack.get(other) ?? []) avoid.add(k);
    }
    const route = buildRoute(segments, stationInputs, {avoid});
    claimedTrack.set(key, route.usedKeys);
    if (route.gaps.length > 0) {
      // A gap is a leg with no path through the track graph, drawn as a straight
      // line between the two stations. buildRoute has always recorded these and
      // nothing ever printed them, so a route made mostly of straight jumps
      // looked exactly like a good one in the build output.
      const shown = route.gaps
        .slice(0, 3)
        .map(([a, b]) => `${a.split(':').pop()}-${b.split(':').pop()}`)
        .join(', ');
      routeGaps.push(
        `${lineNameOf(key)}: ${route.gaps.length}/${stationInputs.length - 1} ` +
          `legs have no track (${shown}${route.gaps.length > 3 ? ', …' : ''})`,
      );
    }
    if (route.lengthM < 500) {
      skippedTooFewStations++;
      continue;
    }

    // Is the recovered running order trustworthy?
    //
    // N02's "line" records are track corridors, not services. JR's trunk routes
    // bundle several parallel alignments under one name, and the graph sweep then
    // interleaves stations from opposite ends — 東北線 came out ordered
    // ...御徒町, 与野, 秋葉原, さいたま新都心, 神田... and closed with a 97 km
    // straight jump across Tokyo, which drew as a line that does not exist.
    //
    // A scrambled order always leaves at least one hop far larger than the rest,
    // so compare the biggest hop against the median. When it fails we keep the
    // track (the raw geometry is fine) and withhold the service, rather than
    // inventing trains that run down a fictional alignment.
    const hops: number[] = [];
    for (let i = 1; i < route.stations.length; i++) {
      hops.push(route.stations[i]!.arc - route.stations[i - 1]!.arc);
    }
    const sortedHops = [...hops].sort((a, b) => a - b);
    const medianHop = sortedHops[sortedHops.length >> 1] ?? 1;
    const maxHop = sortedHops[sortedHops.length - 1] ?? 0;
    const orderingSuspect = maxHop > 3000 && maxHop > medianHop * 6;
    if (orderingSuspect) {
      rejectedOrdering.push(
        `${lineNameOf(key)} (max hop ${(maxHop / 1000).toFixed(1)} km vs median ` +
          `${(medianHop / 1000).toFixed(2)} km)`,
      );
    }

    const [operatorName, lineName] = key.split(' ');
    const id = join_?.railway ?? `n02:${key}`;
    const synthetic = !odptRailway;

    if (synthetic && !orderingSuspect) syntheticCount++;

    const hasService = !orderingSuspect;

    railwayIndex.set(id, railwayOut.length);
    // The N02 join key per railway, kept so the station clusterer can fall back
    // to raw station geometry for lines whose running order we rejected.
    railwayKeys[railwayOut.length] = key;
    const polylineStart = routeStarts.length;

    if (hasService) {
      routeStarts.push(routePoints.length / 2);
      for (let i = 0; i < route.points.length; i++) {
        routePoints.push(route.points[i]!);
      }
      for (let i = 0; i < route.arcs.length; i++)
        routeArcs.push(route.arcs[i]!);

      // Height, wherever a mapped complex says this line runs below ground.
      const matched: DepthHint[] = matchDepthHints(depthHints, lineNameOf(key));
      const heights = assignRouteHeights(
        route.points,
        route.arcs,
        matched,
        DEPTH.snapRadiusM,
        DEPTH.rampM,
      );
      for (let i = 0; i < heights.length; i++) routeY.push(heights[i]!);

      let deepest = 0;
      for (const h of heights) if (h < deepest) deepest = h;
      if (deepest < -1) {
        depthApplied.push(`${lineNameOf(key)} to ${deepest.toFixed(1)} m`);
      }
    } else {
      // Raw clipped segments: correct track, no running order implied.
      for (const seg of segments) {
        routeStarts.push(routePoints.length / 2);
        let arc = 0;
        for (let i = 0; i < seg.length; i += 2) {
          if (i > 0) {
            arc += Math.hypot(seg[i]! - seg[i - 2]!, seg[i + 1]! - seg[i - 1]!);
          }
          routePoints.push(seg[i]!, seg[i + 1]!);
          routeArcs.push(arc);
          routeY.push(0);
        }
      }
    }
    const polylineCount = routeStarts.length - polylineStart;

    if (route.isLoop) loopLines.push(lineNameOf(key));

    railwayOut.push({
      id,
      isLoop: route.isLoop,
      label: odptRailway?.['odpt:railwayTitle']?.ja ?? lineName ?? key,
      // ODPT's title where it has one (Toei), OSM's otherwise.
      labelEn:
        odptRailway?.['odpt:railwayTitle']?.en ||
        extensions[key]?.labelEn ||
        englishFor(operatorName ?? '', lineName ?? '').label,
      operatorEn: englishFor(operatorName ?? '', lineName ?? '').operator,
      operator: operatorName ?? '',
      color: hexToLinear(
        odptRailway?.['odpt:color'] ??
          join_?.color ??
          extensions[key]?.color ??
          operatorColor(operatorName ?? ''),
      ),
      lengthM: route.lengthM,
      synthetic: synthetic && hasService,
      hasService,
      polylineStart,
      polylineCount,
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

  // --- Station areas ---------------------------------------------------------
  //
  // Stations are currently invisible at network zoom, so the map reads as
  // coloured spaghetti with dots crawling along it. What makes a rail network
  // legible is where the lines *meet*, so cluster every railway's stations by
  // proximity and size the marker by how many distinct lines share the cluster.
  // Shinjuku, Ikebukuro, Tokyo and Shibuya then stand out for the right reason,
  // and small stops stay small.
  //
  // This is also the seed of the complex model (PLAN.md §2.1): a cluster is a
  // first approximation of a complex, though real membership is walkable
  // connectivity and must still be authored by hand.
  /**
   * How far apart two platforms of the *same-named* station can be and still be
   * one place.
   *
   * Only same-named stations merge. Merging on proximity alone conflated
   * genuinely different stations that happen to be neighbours: 新宿西口 (Toei
   * Oedo) and 西武新宿 (Seibu) are 130 m apart on different lines, as are 代々木
   * (JR) and 南新宿 (Odakyu). They are not the same place and must not share a
   * marker or a label.
   *
   * A name is the strongest signal available that two platforms are one station,
   * and it is the operators' own answer to the question. Where they agree — 新宿
   * across JR, Keio, Odakyu, Marunouchi, Shinjuku and Oedo — one dot is right;
   * where they disagree, so are we.
   *
   * The radius is generous because same-named platforms can be a long way apart:
   * Shinjuku's own platforms span several hundred metres end to end.
   */
  const CLUSTER_RADIUS_M = 700;

  interface AreaBuild {
    x: number;
    z: number;
    /** The one name every member shares; clusters never span names. */
    name: string;
    railways: Set<number>;
    count: number;
  }
  const areas: AreaBuild[] = [];
  // Grid index so clustering is not quadratic over 2300 stations.
  const grid = new Map<string, number[]>();
  const cellOf = (x: number, z: number) =>
    `${Math.floor(x / CLUSTER_RADIUS_M)},${Math.floor(z / CLUSTER_RADIUS_M)}`;

  let unorderedPlaced = 0;
  for (let ri = 0; ri < railwayOut.length; ri++) {
    const railway = railwayOut[ri]!;
    const seen = new Set<string>();

    // A line whose running order we rejected has station arcs that mean nothing,
    // so sampling the route by arc puts every one of its stations at roughly the
    // same place: 東北線 alone piled 49 names — 上野, 品川, さいたま新都心, 久喜 —
    // onto a single dot near 宇都宮, 90 km from most of them.
    //
    // The arc is the broken part, not the position. N02 gives each station its
    // own geometry, so for these lines we place stations directly from that and
    // ignore the ordering entirely. Refusing to run trains on a line we cannot
    // order does not mean we cannot say where its stations are.
    const positions: Array<{id: string; title: string; x: number; z: number}> =
      railway.hasService
        ? []
        : (stationsByKey.get(railwayKeys[ri] ?? '') ?? []).map(st => ({
            id: st.id,
            title: st.name,
            x: st.x,
            z: st.z,
          }));
    if (!railway.hasService) unorderedPlaced += positions.length;

    for (const st of railway.hasService ? railway.stations : positions) {
      if (seen.has(st.id)) continue; // a loop repeats its closing station
      seen.add(st.id);

      const point = railway.hasService
        ? samplePolyline(
            routePoints,
            routeStarts,
            railway,
            (st as {arc: number}).arc,
            routeArcs,
          )
        : (st as {x: number; z: number});
      if (!point) continue;

      let target: AreaBuild | undefined;
      const cx = Math.floor(point.x / CLUSTER_RADIUS_M);
      const cz = Math.floor(point.z / CLUSTER_RADIUS_M);
      let best = CLUSTER_RADIUS_M * CLUSTER_RADIUS_M;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (const index of grid.get(`${cx + dx},${cz + dz}`) ?? []) {
            const a = areas[index]!;
            // Name first: a nearer platform of a different station is not a
            // candidate at all, however close it is.
            if (a.name !== st.title) continue;
            const d = (a.x - point.x) ** 2 + (a.z - point.z) ** 2;
            if (d < best) {
              best = d;
              target = a;
            }
          }
        }
      }

      if (target) {
        // Running mean keeps the marker centred on its members.
        target.x += (point.x - target.x) / (target.count + 1);
        target.z += (point.z - target.z) / (target.count + 1);
        target.count++;
        target.railways.add(ri);
      } else {
        const area: AreaBuild = {
          x: point.x,
          z: point.z,
          name: st.title,
          railways: new Set([ri]),
          count: 1,
        };
        areas.push(area);
        const key = cellOf(point.x, point.z);
        const bucket = grid.get(key);
        if (bucket) bucket.push(areas.length - 1);
        else grid.set(key, [areas.length - 1]);
      }
    }
  }

  // --- Names ---------------------------------------------------------------
  //
  // N02 names stations in Japanese only, and there is no general way to romanise
  // a Japanese place name from its characters — 日暮里 is Nippori and nothing in
  // the kanji says so. OSM records the reading as `name:en` on the station node,
  // for 2143 of the 2166 station nodes in this view.
  interface OsmStation {
    x: number;
    z: number;
    ja: string;
    en: string;
  }
  const osmStations: OsmStation[] = [];
  try {
    const raw = JSON.parse(
      await readFile(join(RAW_OSM, 'stations.json'), 'utf8'),
    ) as {
      elements: Array<{
        lat?: number;
        lon?: number;
        tags?: Record<string, string>;
      }>;
    };
    for (const el of raw.elements) {
      const en = el.tags?.['name:en'];
      const ja = el.tags?.['name'];
      if (!en || el.lat === undefined || el.lon === undefined) continue;
      const e = geoToEnu(el.lat, el.lon);
      osmStations.push({x: e.x, z: e.z, ja: ja ?? '', en});
    }
  } catch {
    log(
      '  no OSM station names — run `npm run fetch:stations`; labels stay 日本語',
    );
  }

  // Grid index: 1774 areas against 2166 stations is small, but not small enough
  // to be worth 3.8 million distance tests.
  const NAME_RADIUS_M = 700;
  const nameGrid = new Map<string, OsmStation[]>();
  for (const st of osmStations) {
    const key = `${Math.floor(st.x / NAME_RADIUS_M)},${Math.floor(st.z / NAME_RADIUS_M)}`;
    const bucket = nameGrid.get(key);
    if (bucket) bucket.push(st);
    else nameGrid.set(key, [st]);
  }

  const major = new Set(
    (
      JSON.parse(
        await readFile(join(CURATED, 'major-stations.json'), 'utf8'),
      ) as {always: string[]}
    ).always,
  );

  const areaXZ = new Float32Array(areas.length * 2);
  const areaLines = new Uint8Array(areas.length);
  /** 1 for a station named in major-stations.json; see that file for why. */
  const areaMajor = new Uint8Array(areas.length);
  const areaNames: string[] = [];
  const areaNamesEn: string[] = [];
  let romanised = 0;
  for (let i = 0; i < areas.length; i++) {
    const a = areas[i]!;
    areaXZ[i * 2] = a.x;
    areaXZ[i * 2 + 1] = a.z;
    areaLines[i] = Math.min(255, a.railways.size);
    areaNames.push(a.name);
    areaMajor[i] = major.has(a.name) ? 1 : 0;

    // Romanise from OSM. Prefer a station whose Japanese name matches, at any
    // distance within the radius, over a nearer one that does not: stations sit
    // close together here and the nearest is often a different one. 新宿 and
    // 新線新宿 are 200 m apart and romanise differently.
    const cx = Math.floor(a.x / NAME_RADIUS_M);
    const cz = Math.floor(a.z / NAME_RADIUS_M);
    let matched: string | null = null;
    let nearest: string | null = null;
    let bestMatch = Infinity;
    let bestAny = NAME_RADIUS_M ** 2;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const st of nameGrid.get(`${cx + dx},${cz + dz}`) ?? []) {
          const d = (st.x - a.x) ** 2 + (st.z - a.z) ** 2;
          if (d > NAME_RADIUS_M ** 2) continue;
          if (st.ja === a.name && d < bestMatch) {
            bestMatch = d;
            matched = st.en;
          }
          if (d < bestAny) {
            bestAny = d;
            nearest = st.en;
          }
        }
      }
    }
    const en = matched ?? nearest;
    if (en) romanised++;
    areaNamesEn.push(en ?? a.name);
  }
  log(
    `  ${unorderedPlaced} stations on unordered lines placed from raw geometry`,
  );
  log(
    `  ${romanised}/${areas.length} station areas have an English name ` +
      `(${((romanised / areas.length) * 100).toFixed(0)}%)`,
  );

  // Which railways serve each area, as a ragged array: needed so filtering the
  // legend to one company can hide the stations that company does not serve.
  const areaRailwayStarts = new Uint32Array(areas.length + 1);
  const railwayList: number[] = [];
  for (let i = 0; i < areas.length; i++) {
    areaRailwayStarts[i] = railwayList.length;
    for (const r of areas[i]!.railways) railwayList.push(r);
  }
  areaRailwayStarts[areas.length] = railwayList.length;

  const hubs = areas.filter(a => a.railways.size >= 4).length;
  log(
    `  ${areas.length} station areas clustered from ${areas.reduce((n, a) => n + a.count, 0)} ` +
      `platforms (${hubs} served by 4+ lines)`,
  );

  // --- Pack ------------------------------------------------------------------
  // Parallel arrays with no structural link between them, so a missed push in
  // one branch silently shifts every height onto the wrong point. The last time
  // this slipped, routeY covered only the track-only lines and nothing complained.
  if (routeY.length !== routePoints.length / 2) {
    throw new Error(
      `routeY has ${routeY.length} entries for ${routePoints.length / 2} route ` +
        'points — some branch failed to emit a height',
    );
  }
  if (routeArcs.length !== routePoints.length / 2) {
    throw new Error(
      `routeArcs has ${routeArcs.length} entries for ${routePoints.length / 2} points`,
    );
  }

  const chunks: PendingChunk[] = [
    {name: 'routePoints', fmt: 'f32x2', data: Float32Array.from(routePoints)},
    {name: 'routeArcs', fmt: 'f32', data: Float32Array.from(routeArcs)},
    {name: 'routeY', fmt: 'f32', data: Float32Array.from(routeY)},
    {name: 'routeStarts', fmt: 'u32', data: Uint32Array.from(routeStarts)},
    {name: 'trainStarts', fmt: 'u32', data: Uint32Array.from(trainStarts)},
    {name: 'trainRailway', fmt: 'u8', data: Uint8Array.from(trainRailway)},
    {name: 'trainCalendar', fmt: 'u8', data: Uint8Array.from(trainCalendar)},
    {name: 'trainDirection', fmt: 'u8', data: Uint8Array.from(trainDirection)},
    {name: 'stopStation', fmt: 'u16', data: Uint16Array.from(stopStation)},
    {name: 'stopArrive', fmt: 'u32', data: Uint32Array.from(stopArrive)},
    {name: 'stopDepart', fmt: 'u32', data: Uint32Array.from(stopDepart)},
    {name: 'areaXZ', fmt: 'f32x2', data: areaXZ},
    {name: 'areaLines', fmt: 'u8', data: areaLines},
    {name: 'areaMajor', fmt: 'u8', data: areaMajor},
    {name: 'areaRailwayStarts', fmt: 'u32', data: areaRailwayStarts},
    {
      name: 'areaRailways',
      fmt: 'u16',
      data: Uint16Array.from(railwayList),
    },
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
        service:
          r.synthetic && r.hasService
            ? (() => {
                const character = syntheticService(
                  r.lengthM,
                  r.stations.length - 1,
                );
                return {
                  firstDepartSec: SYNTHETIC.firstDepartSec,
                  lastDepartSec: SYNTHETIC.lastDepartSec,
                  peakHeadwaySec: character.peakHeadwaySec,
                  offPeakHeadwaySec: character.offPeakHeadwaySec,
                  dwellSec: SYNTHETIC.dwellSec,
                  runSec: r.stations
                    .slice(1)
                    .map((st, i) =>
                      Math.max(
                        SYNTHETIC.minRunSec,
                        Math.round(
                          (st.arc - r.stations[i]!.arc) / character.cruiseSpeed,
                        ),
                      ),
                    ),
                };
              })()
            : null,
      })),
      calendars: calendarIds,
      directions: directionIds,
      trainCount: trainRailway.length,
      stopCount: stopStation.length,
      trainNumbers,
      areaNames,
      areaNamesEn,
      attribution: [
        '公共交通オープンデータセンター (CC BY 4.0)',
        '国土数値情報 N02 鉄道データ (国土交通省)',
      ],
    },
    chunks,
  );

  log('');
  log(`Wrote ${outPath}`);
  if (rejectedOrdering.length > 0) {
    // Collected since the ordering check was written and never printed, which
    // made "why is this line track-only?" unanswerable without a debugger.
    log(`  ${rejectedOrdering.length} lines had their station order rejected:`);
    for (const reason of rejectedOrdering) log(`      ${reason}`);
  }
  if (routeGaps.length > 0) {
    log(`  ${routeGaps.length} lines have legs with no track under them:`);
    for (const gap of routeGaps) log(`      ${gap}`);
  }

  const trackOnly = railwayOut.filter(r => !r.hasService).length;
  const published = railwayOut.length - syntheticCount - trackOnly;
  log(
    `  ${railwayOut.length} railways: ${published} published, ` +
      `${syntheticCount} synthetic, ${trackOnly} track-only`,
  );
  log(
    `  ${trainRailway.length} real trains, ${stopStation.length} stops, ${bytes(size)}`,
  );
  log(
    `  ${skippedTooFewStations} lines skipped (too few stations or too short)`,
  );
  if (depthApplied.length > 0) {
    log(`  ${depthApplied.length} lines given real depth from OSM:`);
    for (const d of depthApplied) log(`      ${d}`);
  }
  if (loopLines.length > 0) {
    log(
      `  ${loopLines.length} lines closed into rings: ${loopLines.join(', ')}`,
    );
  }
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
