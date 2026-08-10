/**
 * Build the static network-tier backdrop: coastline, rivers, lakes and every rail
 * line in the Kanto view, projected to ENU metres and simplified.
 *
 * Output is one `.stn` chunk that never streams and never changes — see
 * PLAN.md §2.4 for where this sits in the zoom tiers.
 */
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {geoToEnu} from '../src/core/geo.ts';
import type {StyleDescriptor} from '../src/assets/stn-format.ts';
import {readShapefile} from './lib/shapefile.ts';
import {simplify} from './lib/simplify.ts';
import {writeStn, type PendingChunk} from './lib/stn-write.ts';
import {ensureDir, ASSETS, RAW_BASEMAP, RAW_N02} from './lib/paths.ts';
import {log, bytes} from './lib/http.ts';

/**
 * Geodetic extent of the network view. Kanto, not all Japan: N02 is nationwide but
 * we only hold coastline for the Kanto prefectures, and rail lines floating over a
 * void would look broken. Widening this means fetching more C23 prefectures.
 */
const VIEW = {minLat: 34.85, maxLat: 36.6, minLon: 138.85, maxLon: 141.0};

/** Simplification tolerance in metres, per category. */
const TOLERANCE = {coast: 60, river: 90, lake: 60, rail: 25};

/**
 * Minimum polyline length in metres, per category. W05 maps every capillary
 * stream — 27k of them in Kanto — which at network zoom is undifferentiated
 * noise that buries the rail network. Keeping only substantial watercourses
 * leaves the Sumida, Arakawa and Tama doing the orienting work they should.
 * Rail is never filtered: every line is meant to be visible.
 */
const MIN_LENGTH = {coast: 400, river: 4000, lake: 700, rail: 0};

/**
 * N02 line name -> ODPT railway. The join is by Japanese display string because
 * that is all N02 carries (see docs/data-sources.md §5); it is inherently fuzzy,
 * so it lives here as an explicit table rather than a clever matcher.
 *
 * Colours come from `odpt:color` where published. Arakawa and Nippori-Toneri
 * publish none, so those two are the operators' own line colours, hand-entered.
 */
const RAIL_JOIN: Array<{
  n02Operator: string;
  n02Line: string;
  railway: string;
  color: string;
}> = [
  {
    n02Operator: '東京都',
    n02Line: '1号線浅草線',
    railway: 'odpt.Railway:Toei.Asakusa',
    color: '#FF535F',
  },
  {
    n02Operator: '東京都',
    n02Line: '6号線三田線',
    railway: 'odpt.Railway:Toei.Mita',
    color: '#0067B0',
  },
  {
    n02Operator: '東京都',
    n02Line: '10号線新宿線',
    railway: 'odpt.Railway:Toei.Shinjuku',
    color: '#9FB01C',
  },
  {
    n02Operator: '東京都',
    n02Line: '12号線大江戸線',
    railway: 'odpt.Railway:Toei.Oedo',
    color: '#CF3366',
  },
  {
    n02Operator: '東京都',
    n02Line: '荒川線',
    railway: 'odpt.Railway:Toei.Arakawa',
    color: '#E85298',
  },
  {
    n02Operator: '東京都',
    n02Line: '日暮里・舎人ライナー',
    railway: 'odpt.Railway:Toei.NipporiToneri',
    color: '#E7B300',
  },
];

/**
 * Lines with no timetable data still get drawn, dimmed but legible — they are the
 * context that makes the Toei network read as part of a city rather than floating
 * in void. Dim enough to recede, bright enough that nobody mistakes them for
 * absent track.
 */
const UNSCHEDULED_COLOR = '#607C9E';

function hexToLinear(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  const srgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => v / 255);
  // sRGB -> linear, because the swapchain is rendered in linear and resolved out.
  return srgb.map(c =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
}

function polylineLength(points: Float32Array): number {
  let total = 0;
  for (let i = 2; i < points.length; i += 2) {
    total += Math.hypot(
      points[i]! - points[i - 2]!,
      points[i + 1]! - points[i - 1]!,
    );
  }
  return total;
}

interface Polyline {
  /** Interleaved ENU x,z in metres. */
  points: Float32Array;
  styleIndex: number;
}

function inView(lat: number, lon: number): boolean {
  return (
    lat >= VIEW.minLat &&
    lat <= VIEW.maxLat &&
    lon >= VIEW.minLon &&
    lon <= VIEW.maxLon
  );
}

/**
 * Clip a lon/lat ring to the view, projecting as we go.
 *
 * Split into runs of consecutive in-view points, carrying one point of overshoot
 * at each end so lines reach the view edge instead of stopping short of it.
 */
function clipAndProject(lonLat: Float64Array): Float32Array[] {
  const n = lonLat.length / 2;
  const runs: Float32Array[] = [];
  let start = -1;

  const emit = (from: number, to: number) => {
    const lo = Math.max(0, from - 1);
    const hi = Math.min(n - 1, to + 1);
    const count = hi - lo + 1;
    if (count < 2) return;
    const out = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const lon = lonLat[(lo + i) * 2]!;
      const lat = lonLat[(lo + i) * 2 + 1]!;
      const e = geoToEnu(lat, lon);
      out[i * 2] = e.x;
      out[i * 2 + 1] = e.z;
    }
    runs.push(out);
  };

  for (let i = 0; i < n; i++) {
    const ok = inView(lonLat[i * 2 + 1]!, lonLat[i * 2]!);
    if (ok && start < 0) start = i;
    if (!ok && start >= 0) {
      emit(start, i - 1);
      start = -1;
    }
  }
  if (start >= 0) emit(start, n - 1);
  return runs;
}

async function readShapeCategory(
  dir: string,
  suffix: string,
): Promise<Float64Array[]> {
  const out: Float64Array[] = [];
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    log(`  ${dir} missing — skipped`);
    return out;
  }
  for (const f of files.filter(f => f.endsWith(suffix))) {
    const shp = readShapefile(await readFile(join(dir, f)));
    for (const ring of shp.rings) out.push(ring.points);
  }
  return out;
}

async function main(): Promise<void> {
  await ensureDir(ASSETS);

  const styles: StyleDescriptor[] = [];
  const polylines: Polyline[] = [];

  const addStyle = (s: StyleDescriptor): number => {
    styles.push(s);
    return styles.length - 1;
  };

  const addRings = (
    rings: Float64Array[],
    styleIndex: number,
    tol: number,
    minLength: number,
  ) => {
    let kept = 0;
    for (const ring of rings) {
      for (const run of clipAndProject(ring)) {
        const simplified = simplify(run, tol);
        if (simplified.length < 4) continue;
        if (minLength > 0 && polylineLength(simplified) < minLength) continue;
        polylines.push({points: simplified, styleIndex});
        kept++;
      }
    }
    return kept;
  };

  // --- Natural features ------------------------------------------------------
  log('Coastline');
  const coastStyle = addStyle({
    id: 'coast',
    label: 'Coastline',
    labelJa: '海岸線',
    category: 'coast',
    color: hexToLinear('#4E7098'),
    hasSchedule: false,
  });
  const coast = await readShapeCategory(
    join(RAW_BASEMAP, 'C23-06'),
    '_Coastline.shp',
  );
  log(
    `  ${coast.length} rings -> ${addRings(coast, coastStyle, TOLERANCE.coast, MIN_LENGTH.coast)} polylines`,
  );

  log('Rivers');
  const riverStyle = addStyle({
    id: 'river',
    label: 'Rivers',
    labelJa: '河川',
    category: 'river',
    color: hexToLinear('#2E4C6E'),
    hasSchedule: false,
  });
  const rivers = await readShapeCategory(
    join(RAW_BASEMAP, 'W05-08'),
    '_Stream.shp',
  );
  log(
    `  ${rivers.length} rings -> ${addRings(rivers, riverStyle, TOLERANCE.river, MIN_LENGTH.river)} polylines`,
  );

  log('Lakes');
  const lakeStyle = addStyle({
    id: 'lake',
    label: 'Lakes',
    labelJa: '湖沼',
    category: 'lake',
    color: hexToLinear('#2E4C6E'),
    hasSchedule: false,
  });
  const lakes = await readShapeCategory(
    join(RAW_BASEMAP, 'W09-05'),
    '_Lake.shp',
  );
  log(
    `  ${lakes.length} rings -> ${addRings(lakes, lakeStyle, TOLERANCE.lake, MIN_LENGTH.lake)} polylines`,
  );

  // --- Rail ------------------------------------------------------------------
  log('Rail (N02)');
  interface Feature {
    properties: Record<string, string>;
    geometry: {type: string; coordinates: number[][]};
  }
  const geojsonPath = join(
    RAW_N02,
    'N02-25',
    'N02-25_GML',
    'UTF-8',
    'N02-25_RailroadSection.geojson',
  );
  const fc = JSON.parse(await readFile(geojsonPath, 'utf8')) as {
    features: Feature[];
  };

  const unscheduledStyle = addStyle({
    id: 'rail-unscheduled',
    label: 'No timetable data',
    labelJa: '時刻表データなし',
    category: 'rail',
    color: hexToLinear(UNSCHEDULED_COLOR),
    hasSchedule: false,
  });

  const joinIndex = new Map<string, number>();
  for (const j of RAIL_JOIN) {
    joinIndex.set(
      `${j.n02Operator} ${j.n02Line}`,
      addStyle({
        id: j.railway,
        // N02 carries only the Japanese name; these rows are not shown in the
        // legend anyway, since every rail line now comes from route geometry.
        label: j.n02Line,
        labelJa: j.n02Line,
        category: 'rail',
        color: hexToLinear(j.color),
        hasSchedule: true,
        railway: j.railway,
      }),
    );
  }

  let railKept = 0;
  let scheduledKept = 0;
  for (const f of fc.features) {
    if (f.geometry.type !== 'LineString') continue;
    const coords = f.geometry.coordinates;
    const first = coords[0];
    if (!first) continue;
    // Cheap reject before the per-point work: N02 is nationwide.
    if (!inView(first[1]!, first[0]!)) continue;

    const key = `${f.properties['N02_004'] ?? ''} ${f.properties['N02_003'] ?? ''}`;
    const styleIndex = joinIndex.get(key) ?? unscheduledStyle;

    const flat = new Float64Array(coords.length * 2);
    for (let i = 0; i < coords.length; i++) {
      flat[i * 2] = coords[i]![0]!;
      flat[i * 2 + 1] = coords[i]![1]!;
    }
    const added = addRings([flat], styleIndex, TOLERANCE.rail, MIN_LENGTH.rail);
    railKept += added;
    if (styleIndex !== unscheduledStyle) scheduledKept += added;
  }
  log(`  ${railKept} polylines (${scheduledKept} with timetables)`);

  // --- Pack ------------------------------------------------------------------
  let pointCount = 0;
  for (const p of polylines) pointCount += p.points.length / 2;

  const points = new Float32Array(pointCount * 2);
  const starts = new Uint32Array(polylines.length + 1);
  const styleIds = new Uint16Array(polylines.length);

  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  let w = 0;
  for (let i = 0; i < polylines.length; i++) {
    const p = polylines[i]!;
    starts[i] = w / 2;
    styleIds[i] = p.styleIndex;
    points.set(p.points, w);
    for (let k = 0; k < p.points.length; k += 2) {
      const x = p.points[k]!;
      const z = p.points[k + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    w += p.points.length;
  }
  starts[polylines.length] = w / 2;

  const chunks: PendingChunk[] = [
    {name: 'points', fmt: 'f32x2', data: points},
    {name: 'starts', fmt: 'u32', data: starts},
    {name: 'styles', fmt: 'u16', data: styleIds},
  ];

  const outPath = join(ASSETS, 'basemap.stn');
  const size = await writeStn(
    outPath,
    {
      kind: 'basemap',
      origin: [35.6896, 139.7006],
      bounds: [minX, minZ, maxX, maxZ],
      geoBounds: [VIEW.minLat, VIEW.minLon, VIEW.maxLat, VIEW.maxLon],
      styles,
      polylineCount: polylines.length,
      pointCount,
      attribution: [
        '国土数値情報 (国土交通省) — N02 鉄道, C23 海岸線, W05 河川, W09 湖沼',
      ],
    },
    chunks,
  );

  log('');
  log(`Wrote ${outPath}`);
  log(
    `  ${polylines.length} polylines, ${pointCount} points, ${styles.length} styles, ${bytes(size)}`,
  );
  log(
    `  ENU bounds x[${minX.toFixed(0)}, ${maxX.toFixed(0)}] z[${minZ.toFixed(0)}, ${maxZ.toFixed(0)}]`,
  );
}

await main();
