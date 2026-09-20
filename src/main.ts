/**
 * M1 — the network view. See PLAN.md §5.
 */
import {loadStn, type F32, type U32} from './assets/stn.ts';
import type {BasemapManifest} from './assets/stn-format.ts';
import {createRenderer} from './render/create.ts';
import type {
  Backend,
  Renderer,
  LineGeometry,
  ComplexGeometry,
  ComplexPart,
} from './render/api.ts';
import {OrbitCamera} from './scene/camera.ts';
import {Controls} from './scene/controls.ts';
import {
  Network,
  type TimetableManifest,
  type TrainPose,
} from './transit/trains.ts';
import {toServiceMoment, calendarCandidates, DAY_SEC} from './core/time.ts';
import {consistFor, carOffsetM, type Consist} from './transit/consist.ts';
import {carriagePose, type CarriagePose} from './transit/carriage.ts';
import {geoToEnu} from './core/geo.ts';
import {AppUi, type ClockState, type LegendEntry} from './ui/app.ts';
import {StationLabels, type StationArea} from './ui/labels.ts';
import {showAbout, caveats} from './ui/about.ts';
import {preferredLanguage, storeLanguage} from './ui/language.ts';

/** Line widths in pixels, by style category. */
const WIDTH = {
  coast: 1.5,
  river: 1.1,
  lake: 1.2,
  rail: 1.3,
  route: 2.6,
  synthetic: 1.7,
};

/**
 * Opacity by category. The ordering is the whole readability strategy at this
 * tier: scheduled routes read first, other rail sits behind them as network
 * context, water recedes furthest while still shaping the coastline.
 */
const ALPHA = {
  coast: 0.85,
  river: 0.6,
  lake: 0.75,
  rail: 0.5,
  route: 1,
  /** Fabricated services are visibly lighter than published ones. */
  synthetic: 0.62,
};

/**
 * Zoom tiers (PLAN.md §2.4). The complex fades in as the camera closes on it and
 * the flat network map fades back, so there is one continuous world rather than
 * two modes. Distances in metres.
 */
const TIER = {complexNear: 400, complexFar: 3000};

/**
 * A train switches from a dot to a chain of carriages once it is close enough
 * that a dot would be a lie — at 1.2 km a 160 m formation is several pixels long,
 * so drawing it as one mark hides both its length and which way it faces.
 *
 * The test is per train, not per camera: near a station some trains are metres
 * away and others kilometres, and they should not all change together.
 */
const CAR_VISIBLE_RANGE_M = 1600;

/**
 * How close the camera must be to a complex before it is drawn at all.
 *
 * Measured to the edge of its footprint rather than its centre — Tokyo's is
 * 2.4 km long. Shinjuku and Shibuya are 3.4 km apart, so this keeps one off the
 * horizon while the other is being read.
 */
const COMPLEX_VISIBLE_RANGE_M = 1400;

/** Bounded so a pathological view cannot try to draw the whole network as boxes. */
const MAX_CARS = 6000;

/**
 * Lateral offset of a train from its route centreline, in car widths.
 *
 * A route is one polyline shared by both directions, so without this an up-train
 * and a down-train occupy the same metres and slide through each other. Each
 * train shifts to the **left of its own heading**, which is the side Japanese
 * railways run on, so the two directions separate onto their own tracks and pass
 * cleanly.
 *
 * Applied to carriages only: at the zoom where dots are drawn, three metres is
 * well under a pixel.
 */
const TRACK_OFFSET_WIDTHS = 1.05;

/**
 * X-ray palette by category, as line styles.
 *
 * The ordering here is the whole argument of the view. A station complex is a
 * circulation diagram that happens to have walls, so the passages, stairs and
 * platform edges are drawn wide, bright and fully opaque, and the enclosure is
 * drawn thin and faint. Weighting them equally is what made the previous surface
 * version unreadable: 1742 wall ways against 783 footways simply drowned the
 * corridors, and the corridors are the part that says how the place works.
 *
 * `depthCue` is off for circulation on purpose — a passage on the far side of the
 * complex is as informative as one nearby — and on for the enclosure, which is
 * what gives the drawing its front-to-back.
 */
const XRAY_STYLE: Record<
  string,
  {
    color: [number, number, number];
    alpha: number;
    width: number;
    brightness: number;
    depthCue: number;
  }
> = {
  // Circulation: the subject.
  footway: {
    color: [0.34, 0.95, 0.8],
    alpha: 0.9,
    width: 1.5,
    brightness: 1,
    depthCue: 0.2,
  },
  steps: {
    color: [0.8, 0.62, 1.0],
    alpha: 1,
    width: 1.8,
    brightness: 1.3,
    depthCue: 0,
  },
  entrance: {
    color: [1.0, 0.93, 0.45],
    alpha: 1,
    width: 2.6,
    brightness: 1.4,
    depthCue: 0,
  },
  // Platforms: where circulation meets the trains.
  platform: {
    color: [1.0, 0.74, 0.28],
    alpha: 1,
    width: 1.8,
    brightness: 1.2,
    depthCue: 0.15,
  },
  // Enclosure: the vessel, not the subject — but it still has to be legible.
  //
  // These were tuned down until whole levels were effectively invisible: a wall
  // at 0.42 alpha, 0.85 brightness and full depth-cue faded to nothing a few
  // hundred metres out, which is most of the complex from any useful viewpoint.
  // Being quieter than the corridors is the point; being unreadable is not, so
  // the depth cue no longer runs all the way to 0.22 either.
  wall: {
    color: [0.42, 0.66, 0.95],
    alpha: 0.72,
    width: 1,
    brightness: 1.05,
    depthCue: 0.55,
  },
  floor: {
    color: [0.3, 0.52, 0.8],
    alpha: 0.5,
    width: 1,
    brightness: 0.95,
    depthCue: 0.7,
  },
  rail: {
    color: [0.95, 0.45, 0.5],
    alpha: 0.6,
    width: 1.2,
    brightness: 1,
    depthCue: 0.5,
  },
};

/**
 * Complexes to load, in the order they appear in the UI.
 *
 * Each is an authored model with its own bbox and sub-areas; see
 * data/curated/complexes.json.
 */
const COMPLEXES = [
  'shinjuku',
  'shibuya',
  'tokyo',
  'akasaka-mitsuke',
  'ikebukuro',
];

interface ComplexManifest {
  kind: 'complex';
  id: string;
  title: {ja: string; en: string};
  center: [number, number];
  bounds: [number, number, number, number, number, number];
  subAreas: Array<{id: string; operator: string; kind: string; note: string}>;
  parts: ComplexPart[];
  /** Stations this complex contains, by Japanese name. */
  memberStations: string[];
  attribution: string[];
}

function buildComplexGeometry(file: {
  manifest: ComplexManifest;
  f32(name: string): F32;
  u32(name: string): U32;
}): ComplexGeometry {
  const parts = file.manifest.parts;
  const partColors: F32 = new Float32Array(parts.length * 4);
  const partParams: F32 = new Float32Array(parts.length * 4);

  const segments = file.u32('segments');
  // Part index per segment, so the whole complex is one draw call rather than
  // one per (subArea, category) bucket.
  const segmentPart: U32 = new Uint32Array(segments.length);

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const style = XRAY_STYLE[part.category] ?? {
      color: [0.5, 0.5, 0.5] as [number, number, number],
      alpha: 0.3,
      width: 1,
      brightness: 1,
      depthCue: 1,
    };
    partColors.set(style.color, i * 4);
    partColors[i * 4 + 3] = style.alpha;
    partParams[i * 4] = style.width;
    partParams[i * 4 + 1] = style.brightness;
    partParams[i * 4 + 2] = style.depthCue;
    partParams[i * 4 + 3] = 0;

    segmentPart.fill(
      i,
      part.segmentOffset,
      part.segmentOffset + part.segmentCount,
    );
  }

  return {
    points: file.f32('points'),
    segments,
    segmentPart,
    parts,
    partColors,
    partParams,
  };
}

/**
 * Concatenate several complexes into the buffers the renderer draws in one call.
 *
 * They are kilometres apart, so there is nothing to gain from culling one while
 * looking at another — and a single instanced draw over all of them costs one
 * call rather than one per complex. Segment and part indices are rebased as
 * they are appended, which is the only thing that makes this more than a splice.
 */
function mergeComplexGeometry(pieces: ComplexGeometry[]): ComplexGeometry {
  if (pieces.length === 1) return pieces[0]!;

  // Sized up front and filled with `set`. The obvious `push(...piece.points)`
  // overflows the call stack — Shinjuku alone is 200k floats, and spread passes
  // every one as an argument.
  const totalPoints = pieces.reduce((n, p) => n + p.points.length, 0);
  const totalSegments = pieces.reduce((n, p) => n + p.segments.length, 0);
  const totalParts = pieces.reduce((n, p) => n + p.parts.length, 0);

  const points = new Float32Array(totalPoints) as F32;
  const segments = new Uint32Array(totalSegments) as U32;
  const segmentPart = new Uint32Array(totalSegments) as U32;
  const partColors = new Float32Array(totalParts * 4) as F32;
  const partParams = new Float32Array(totalParts * 4) as F32;
  const parts: ComplexPart[] = [];

  let pointAt = 0;
  let segmentAt = 0;
  for (const piece of pieces) {
    const pointBase = pointAt / 3;
    const partBase = parts.length;

    points.set(piece.points, pointAt);
    for (let i = 0; i < piece.segments.length; i++) {
      segments[segmentAt + i] = piece.segments[i]! + pointBase;
      segmentPart[segmentAt + i] = piece.segmentPart[i]! + partBase;
    }
    partColors.set(piece.partColors, partBase * 4);
    partParams.set(piece.partParams, partBase * 4);
    for (const part of piece.parts) {
      parts.push({...part, segmentOffset: part.segmentOffset + segmentAt});
    }

    pointAt += piece.points.length;
    segmentAt += piece.segments.length;
  }

  return {points, segments, segmentPart, parts, partColors, partParams};
}

interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function fail(message: string): never {
  const boot = document.querySelector('#boot');
  if (boot) boot.textContent = message;
  throw new Error(message);
}

/**
 * Merge the basemap polylines and the per-railway routes into one segment soup.
 *
 * Segments rather than polylines because the shader draws one instance per
 * segment; building the index here costs a single pass and keeps the asset
 * compact (a shared point buffer instead of duplicated endpoints).
 */
function buildLineGeometry(
  basemap: {
    points: Float32Array;
    starts: Uint32Array;
    styles: Uint16Array;
    manifest: BasemapManifest;
  },
  routes: {
    points: Float32Array;
    y: Float32Array;
    starts: Uint32Array;
    manifest: TimetableManifest;
  },
): {
  geometry: LineGeometry;
  legend: LegendEntry[];
  /** Style index of railway 0; railway r is at routeStyleBase + r. */
  routeStyleBase: number;
  /** Ground extent of each railway's drawn track, for framing it. */
  railwayBounds: Bounds[];
} {
  const styleColors: number[] = [];
  const styleWidths: number[] = [];
  const legend: LegendEntry[] = [];

  for (const s of basemap.manifest.styles) {
    styleColors.push(s.color[0], s.color[1], s.color[2], ALPHA[s.category]);
    styleWidths.push(WIDTH[s.category]);
  }
  // The basemap no longer contributes a legend row: it used to carry the "no
  // timetable data" rail layer, and every rail line now comes from route
  // geometry instead.
  // Every railway is drawn from its own route geometry, so lines sit exactly
  // where their trains run. Published services get full weight; fabricated ones
  // are drawn lighter and thinner so measured and invented differ at a glance,
  // and only published ones earn a legend row — 141 synthetic entries would bury
  // the six real ones.
  const routeStyleBase = styleColors.length / 4;
  for (const r of routes.manifest.railways) {
    styleColors.push(
      r.color[0],
      r.color[1],
      r.color[2],
      r.hasService ? (r.synthetic ? ALPHA.synthetic : ALPHA.route) : ALPHA.rail,
    );
    styleWidths.push(r.synthetic ? WIDTH.synthetic : WIDTH.route);
    legend.push({
      label: r.labelEn || r.label,
      labelJa: r.label,
      operator: r.operator || '東京都',
      operatorEn: r.operatorEn || r.operator || 'Toei',
      styleIndex: routeStyleBase + routes.manifest.railways.indexOf(r),
      color: r.color,
      published: !r.synthetic && r.hasService,
      hasService: r.hasService,
    });
  }

  const totalPoints = basemap.points.length / 2 + routes.points.length / 2;
  const points: F32 = new Float32Array(totalPoints * 2);
  points.set(basemap.points, 0);
  points.set(routes.points, basemap.points.length);
  const routePointOffset = basemap.points.length / 2;

  // Water and coastline stay at zero; rail takes the height its trains run at.
  const pointY: F32 = new Float32Array(totalPoints);
  pointY.set(routes.y, routePointOffset);

  const segments: number[] = [];
  const segmentStyle: number[] = [];

  for (let i = 0; i + 1 < basemap.starts.length; i++) {
    const style = basemap.styles[i]!;
    const descriptor = basemap.manifest.styles[style];
    // Every rail line now comes from route geometry, so the basemap's own copy
    // would only double each stroke and thicken it unevenly. Water only.
    if (descriptor?.category === 'rail') continue;
    for (let p = basemap.starts[i]!; p + 1 < basemap.starts[i + 1]!; p++) {
      segments.push(p);
      segmentStyle.push(style);
    }
  }

  // A railway may own several polylines: track-only lines keep their raw source
  // segments rather than a single stitched route.
  //
  // The extent of each is collected on the way past, so the legend can fly the
  // camera to a line without a second walk over 64,000 points.
  const railwayBounds: Bounds[] = [];
  for (let r = 0; r < routes.manifest.railways.length; r++) {
    const railway = routes.manifest.railways[r]!;
    const box: Bounds = {
      minX: Infinity,
      maxX: -Infinity,
      minZ: Infinity,
      maxZ: -Infinity,
    };
    for (
      let k = railway.polylineStart;
      k < railway.polylineStart + railway.polylineCount;
      k++
    ) {
      for (let p = routes.starts[k]!; p + 1 < routes.starts[k + 1]!; p++) {
        segments.push(routePointOffset + p);
        segmentStyle.push(routeStyleBase + r);
        const x = routes.points[p * 2]!;
        const z = routes.points[p * 2 + 1]!;
        if (x < box.minX) box.minX = x;
        if (x > box.maxX) box.maxX = x;
        if (z < box.minZ) box.minZ = z;
        if (z > box.maxZ) box.maxZ = z;
      }
    }
    railwayBounds.push(box);
  }

  return {
    railwayBounds,
    geometry: {
      points,
      pointY,
      segments: toU32(segments),
      segmentStyle: toU32(segmentStyle),
      styleColors: toF32(styleColors),
      styleWidths: toF32(styleWidths),
    },
    legend,
    routeStyleBase,
  };
}

/**
 * `Float32Array.from(...)` is typed `Float32Array<ArrayBufferLike>`, which WebGPU
 * will not accept; constructing by length and filling keeps the buffer concrete.
 */
function toF32(values: number[]): F32 {
  const out: F32 = new Float32Array(values.length);
  out.set(values);
  return out;
}

function toU32(values: number[]): U32 {
  const out: U32 = new Uint32Array(values.length);
  out.set(values);
  return out;
}

/** Pack a linear colour into a float whose bits the shader unpacks as rgb8. */
function packColor(color: [number, number, number]): number {
  const enc = (c: number) =>
    Math.max(
      0,
      Math.min(
        255,
        Math.round(
          255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055),
        ),
      ),
    );
  const bits = (enc(color[0]) << 16) | (enc(color[1]) << 8) | enc(color[2]);
  return new Float32Array(new Uint32Array([bits]).buffer)[0]!;
}

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#view');
  const boot = document.querySelector<HTMLElement>('#boot');
  if (!canvas || !boot) fail('index.html is missing #view or #boot');

  boot.textContent = 'Loading…';

  let renderer: Renderer;
  let backend: Backend;
  let backendReason: string | undefined;
  try {
    ({renderer, backend, reason: backendReason} = await createRenderer(canvas));
  } catch (err) {
    fail(
      'Neither WebGPU nor WebGL2 could start: ' +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  const [basemapFile, timetableFile, ...complexFiles] = await Promise.all([
    // Document-relative, not root-relative: GitHub Pages serves a project site
    // from /<repo>/, so a leading slash would look for the assets at the domain
    // root and 404. Relative paths work at any base.
    loadStn<BasemapManifest>('./assets/basemap.stn'),
    loadStn<TimetableManifest>('./assets/timetables.stn'),
    ...COMPLEXES.map(id =>
      loadStn<ComplexManifest>(`./assets/complex-${id}.stn`),
    ),
  ]);

  const network = new Network(timetableFile);

  const {geometry, legend, routeStyleBase, railwayBounds} = buildLineGeometry(
    {
      points: basemapFile.f32('points'),
      starts: basemapFile.u32('starts'),
      styles: basemapFile.u16('styles'),
      manifest: basemapFile.manifest,
    },
    {
      points: timetableFile.f32('routePoints'),
      y: timetableFile.f32('routeY'),
      starts: timetableFile.u32('routeStarts'),
      manifest: timetableFile.manifest,
    },
  );

  renderer.setLines(geometry);
  const complexGeometries = complexFiles.map(buildComplexGeometry);
  const mergedComplex = mergeComplexGeometry(complexGeometries);
  renderer.setComplex(mergedComplex);

  /**
   * Where each complex is, and which parts of the merged buffer are its own.
   *
   * They are kilometres apart and only one can be the subject at a time —
   * Shinjuku on the horizon while you are reading Shibuya is clutter, and at
   * Tokyo it is 6 km of it.
   */
  const complexRanges: Array<{
    firstPart: number;
    partCount: number;
    bounds: {minX: number; maxX: number; minZ: number; maxZ: number};
  }> = [];
  {
    let firstPart = 0;
    for (let i = 0; i < complexGeometries.length; i++) {
      const [minX, , minZ, maxX, , maxZ] = complexFiles[i]!.manifest.bounds;
      complexRanges.push({
        firstPart,
        partCount: complexGeometries[i]!.parts.length,
        bounds: {minX, maxX, minZ, maxZ},
      });
      firstPart += complexGeometries[i]!.parts.length;
    }
  }

  /**
   * Hide a distant complex by zeroing the alpha of its parts.
   *
   * Cheaper than a draw call per complex and needs no shader change: the x-ray
   * is one instanced draw over all of them, and a part with no alpha contributes
   * nothing to an additive pass.
   */
  const shownColors: F32 = new Float32Array(mergedComplex.partColors);
  let shownMask = -1;
  const updateComplexVisibility = (eyeX: number, eyeZ: number): void => {
    let mask = 0;
    for (let i = 0; i < complexRanges.length; i++) {
      const {bounds} = complexRanges[i]!;
      // Distance to the footprint, not to its centre: Tokyo's is 2.4 km long.
      const dx = Math.max(bounds.minX - eyeX, 0, eyeX - bounds.maxX);
      const dz = Math.max(bounds.minZ - eyeZ, 0, eyeZ - bounds.maxZ);
      if (Math.hypot(dx, dz) < COMPLEX_VISIBLE_RANGE_M) mask |= 1 << i;
    }
    if (mask === shownMask) return;
    shownMask = mask;
    for (let i = 0; i < complexRanges.length; i++) {
      const {firstPart, partCount} = complexRanges[i]!;
      const shown = (mask & (1 << i)) !== 0;
      for (let p = firstPart; p < firstPart + partCount; p++) {
        shownColors[p * 4 + 3] = shown
          ? mergedComplex.partColors[p * 4 + 3]!
          : 0;
      }
    }
    renderer.updateComplexStyles(shownColors, mergedComplex.partParams);
  };
  renderer.initTrains(network.trainCount);
  renderer.initCars(MAX_CARS);

  // Station areas: x, z, line count, unused.
  const stationAreas: StationArea[] = [];
  /** The unfiltered marker buffer, kept so clearing the filter can restore it. */
  let allStationData: F32 = new Float32Array(0);
  {
    const xz = timetableFile.f32('areaXZ');
    const lines = timetableFile.u8('areaLines');
    const major = timetableFile.u8('areaMajor');
    const railwayStarts = timetableFile.u32('areaRailwayStarts');
    const railwayList = timetableFile.u16('areaRailways');
    const {areaNames, areaNamesEn} = timetableFile.manifest;

    allStationData = new Float32Array(lines.length * 4);
    const areas = allStationData;
    for (let i = 0; i < lines.length; i++) {
      areas[i * 4] = xz[i * 2]!;
      areas[i * 4 + 1] = xz[i * 2 + 1]!;
      areas[i * 4 + 2] = lines[i]!;

      stationAreas.push({
        x: xz[i * 2]!,
        z: xz[i * 2 + 1]!,
        lines: lines[i]!,
        major: major[i] === 1,
        ja: areaNames[i] ?? '',
        en: areaNamesEn[i] ?? areaNames[i] ?? '',
        railways: Array.from(
          railwayList.subarray(railwayStarts[i]!, railwayStarts[i + 1]!),
        ),
      });
    }
    renderer.setStationAreas(areas);
  }

  const labels = new StationLabels(
    document.querySelector<HTMLElement>('#labels')!,
  );
  labels.setAreas(stationAreas);
  labels.setComplexes(
    complexFiles.map(file => {
      const [minX, , minZ, maxX, , maxZ] = file.manifest.bounds;
      return {
        members: file.manifest.memberStations,
        bounds: {minX, maxX, minZ, maxZ},
      };
    }),
  );
  labels.refreshObstacles();
  window.addEventListener('resize', () => labels.refreshObstacles());
  // A disclosure opening or closing resizes the legend, and the legend is by far
  // the largest thing labels have to keep clear of.
  document.addEventListener(
    'toggle',
    () => labels.refreshObstacles(),
    // `toggle` does not bubble; capture is the only way to see it from here.
    true,
  );

  // --- Clock -----------------------------------------------------------------
  const now = toServiceMoment(new Date());
  /**
   * Opens at the current time, running at a minute a second.
   *
   * Real time is the honest default and the wrong one. At network zoom the
   * whole region is 42 km across, so a train covers about a third of a pixel
   * per second: the map looks like a still image of a railway rather than a
   * railway. Sixty times makes it obviously alive in the first second, which is
   * the only second most people give it.
   *
   * The cost is drift — a minute of watching puts the clock an hour out — and
   * that is acceptable here in a way it would not be for a departure board: 141
   * of the 147 lines are running invented schedules anyway, so "now" was never
   * the claim. The clock is on screen, the rate is shown, and `now` snaps back
   * to real time at ×1.
   */
  const clock: ClockState = {
    sec: now.sec,
    day: now.day,
    rate: 60,
    live: false,
  };

  const ui = new AppUi(
    document.querySelector<HTMLElement>('#ui')!,
    clock,
    () => {
      if (clock.live) {
        const m = toServiceMoment(new Date());
        clock.sec = m.sec;
        clock.day = m.day;
      }
    },
  );

  const syntheticCount = timetableFile.manifest.railways.filter(
    r => r.synthetic,
  ).length;
  ui.setSyntheticNote(syntheticCount);
  ui.setBackend(backend, backendReason);
  ui.setLegend(
    legend,
    [
      ...timetableFile.manifest.attribution,
      ...basemapFile.manifest.attribution,
      ...new Set(complexFiles.flatMap(f => f.manifest.attribution)),
    ],
    styles => renderer.setHighlightedStyles(styles),
    visible => applyLineFilter(visible),
    styles => frameStyles(styles),
  );
  // One switch for every name on screen, remembered between visits.
  const language = preferredLanguage();
  ui.setLanguage(language);
  labels.setLanguage(language);
  ui.setLanguageToggle(language, next => {
    storeLanguage(next);
    ui.setLanguage(next);
    labels.setLanguage(next);
  });
  ui.sync();

  // --- Camera ----------------------------------------------------------------
  const camera = new OrbitCamera({
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    distance: 42_000,
    yaw: 0,
    pitch: 1.15,
  });
  const controls = new Controls(canvas, camera);

  ui.setComplexButtons(
    complexFiles.map(file => ({
      ja: file.manifest.title.ja,
      en: file.manifest.title.en,
    })),
    (index: number) => {
      const file = complexFiles[index]!;
      const centre = geoToEnu(file.manifest.center[0], file.manifest.center[1]);
      // Only `desired` is set; the spring in camera.ts does the flight, which is
      // why this and a user drag feel like the same mechanism.
      Object.assign(camera.desired, {
        targetX: centre.x,
        targetY: -12,
        targetZ: centre.z,
        // Low pitch on purpose: the point of an x-ray is the vertical stack, and
        // from above a ten-level complex collapses into one busy plan view.
        distance: 780,
        pitch: 0.26,
      });
    },
  );
  ui.onFocus(() => {
    Object.assign(camera.desired, {
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 42_000,
      pitch: 1.15,
    });
  });

  // --- Frame loop ------------------------------------------------------------
  const instanceData: F32 = new Float32Array(network.trainCount * 8);
  const pose: TrainPose = {
    x: 0,
    y: 0,
    z: 0,
    arc: 0,
    dwelling: false,
    railway: 0,
    direction: 1,
  };
  const active: number[] = [];
  /**
   * Which railways to draw, mirroring the legend's checkboxes.
   *
   * A byte per railway rather than a Set: this is read once per active train per
   * frame, some thousands of times, and a typed-array index beats a hash lookup
   * by enough to matter at that rate.
   */
  /**
   * Fly the camera to cover the track of these line styles.
   *
   * Clicking a line in a list of 147 and then having to find it on the map is
   * most of the work; this does that part. Framed from above, because the shape
   * of a route is a plan-view fact — the Yamanote is a ring and the Chuo is a
   * straight line across the middle, and neither reads at a low angle.
   */
  function frameStyles(styles: number[]): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const style of styles) {
      const box = railwayBounds[style - routeStyleBase];
      // Basemap styles have no railway behind them, and a line we hold no
      // geometry for has an empty box.
      if (!box || !Number.isFinite(box.minX)) continue;
      minX = Math.min(minX, box.minX);
      maxX = Math.max(maxX, box.maxX);
      minZ = Math.min(minZ, box.minZ);
      maxZ = Math.max(maxZ, box.maxZ);
    }
    if (!Number.isFinite(minX)) return;

    const width = maxX - minX;
    const depth = maxZ - minZ;
    const aspect = window.innerWidth / Math.max(1, window.innerHeight);
    // Fit the taller of the two axes into the vertical field of view, with the
    // horizontal one divided by the aspect so a long east-west line is framed
    // by the width it actually has on screen.
    const fit = Math.max(depth, width / aspect);
    const distance = Math.max(
      600,
      (fit * 0.5) / Math.tan(camera.fovY * 0.5) + 400,
    );

    Object.assign(camera.desired, {
      targetX: (minX + maxX) * 0.5,
      targetY: 0,
      targetZ: (minZ + maxZ) * 0.5,
      distance,
      pitch: 1.25,
    });
    camera.clamp(camera.desired);
  }

  const railwayVisible = new Uint8Array(
    timetableFile.manifest.railways.length,
  ).fill(1);

  function applyLineFilter(visible: Set<number> | null): void {
    for (let r = 0; r < railwayVisible.length; r++) {
      railwayVisible[r] =
        visible === null || visible.has(routeStyleBase + r) ? 1 : 0;
    }

    if (visible === null) {
      renderer.setVisibleStyles(null);
      labels.setVisibleRailways(null);
      renderer.setStationAreas(allStationData);
      return;
    }

    // The legend filters *railways*. Styles below routeStyleBase are the
    // basemap — coastline, rivers, lakes — which are not lines anyone ticked and
    // must survive any filter, or narrowing to one company deletes the map it
    // runs across.
    const withBasemap = new Set(visible);
    for (let i = 0; i < routeStyleBase; i++) withBasemap.add(i);
    renderer.setVisibleStyles(withBasemap);

    const shownRailways = new Set<number>();
    for (let r = 0; r < railwayVisible.length; r++) {
      if (railwayVisible[r]) shownRailways.add(r);
    }
    // Labels and markers follow the same filter: with one company shown, a dot
    // on a station it does not serve is pointing at nothing.
    labels.setVisibleRailways(shownRailways);

    const kept: number[] = [];
    for (let i = 0; i < stationAreas.length; i++) {
      if (stationAreas[i]!.railways.some(r => shownRailways.has(r)))
        kept.push(i);
    }
    const filtered: F32 = new Float32Array(kept.length * 4);
    for (let i = 0; i < kept.length; i++) {
      const area = stationAreas[kept[i]!]!;
      filtered[i * 4] = area.x;
      filtered[i * 4 + 1] = area.z;
      // Re-count against what is actually shown, so a marker's size describes
      // the network on screen rather than one that has been filtered away.
      filtered[i * 4 + 2] = area.railways.filter(r =>
        shownRailways.has(r),
      ).length;
    }
    renderer.setStationAreas(filtered);
  }

  const railwayColors = timetableFile.manifest.railways.map(r =>
    packColor(r.color),
  );
  const consists: Consist[] = timetableFile.manifest.railways.map(r =>
    consistFor(r.id, r.label),
  );
  const carData: F32 = new Float32Array(MAX_CARS * 12);
  const car: CarriagePose = {x: 0, y: 0, z: 0, dx: 1, dz: 0, slope: 0};

  // Precompute which calendar each train's railway should use today, so the
  // per-frame filter is an array lookup rather than string work.
  let calendarAllowed = new Uint8Array(network.trainCount);
  let calendarDay = -1;
  const refreshCalendar = () => {
    const candidates = calendarCandidates(clock.day);
    calendarAllowed = new Uint8Array(network.trainCount);
    for (let i = 0; i < network.publishedTrainCount; i++) {
      const id = network.calendarOf(i);
      calendarAllowed[i] = candidates.some(c => id.endsWith(`:${c}`)) ? 1 : 0;
    }
    // Fabricated services run the same pattern every day: inventing a weekday /
    // weekend distinction would be inventing a second layer of fiction on top of
    // the first, and claiming knowledge the data does not contain.
    calendarAllowed.fill(1, network.publishedTrainCount);
    calendarDay = clock.day.getTime();
  };
  refreshCalendar();

  // Debug handle for the screenshot harness in test/visual. Attached rather than
  // exported because the harness drives a real page, and reproducing a reported
  // visual bug means putting the camera exactly where the reporter had it.
  (window as unknown as {tsubway?: unknown}).tsubway = {
    camera,
    renderer,
    clock,
    backend,
    stationAreas,
    // Exposed so the visual harness can find a train on a real curve rather
    // than a camera position guessed at from a screenshot.
    network,
  };

  boot.style.display = 'none';

  // Up front, not in a footnote: this view looks far more authoritative than it
  // is, and someone who reads the caveats and then looks is better served than
  // someone who looks first and finds out later.
  const disclaimer = () =>
    showAbout(
      caveats({
        syntheticLines: syntheticCount,
        totalLines: timetableFile.manifest.railways.length,
        trackOnlyLines: timetableFile.manifest.railways.filter(
          r => !r.hasService,
        ).length,
        complexes: complexFiles.length,
      }),
    );
  disclaimer();
  document.querySelector('.places .about')?.addEventListener('click', () => {
    disclaimer();
  });

  let lastFrame = performance.now();
  let uiAccumulator = 0;

  const frame = (nowMs: number) => {
    const dt = Math.min(0.1, (nowMs - lastFrame) / 1000);
    lastFrame = nowMs;

    if (clock.live) {
      const m = toServiceMoment(new Date());
      clock.sec = m.sec;
      clock.day = m.day;
    } else if (clock.rate !== 0) {
      clock.sec += dt * clock.rate;
      if (clock.sec >= DAY_SEC) {
        clock.sec -= DAY_SEC;
        clock.day = new Date(clock.day.getTime() + DAY_SEC * 1000);
      }
    }
    if (clock.day.getTime() !== calendarDay) refreshCalendar();

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    controls.update(dt);
    camera.update(dt);
    renderer.time = nowMs / 1000;

    network.activeTrains(clock.sec, i => calendarAllowed[i] === 1, active);
    let count = 0;
    let cars = 0;
    const eyeX = camera.eye[0]!;
    const eyeZ = camera.eye[2]!;
    const rangeSq = CAR_VISIBLE_RANGE_M * CAR_VISIBLE_RANGE_M;

    for (const train of active) {
      if (!network.poseAt(train, clock.sec, pose)) continue;
      if (!railwayVisible[pose.railway]) continue;

      const near =
        (pose.x - eyeX) * (pose.x - eyeX) + (pose.z - eyeZ) * (pose.z - eyeZ) <
        rangeSq;

      if (near && cars + 32 < MAX_CARS) {
        // Each carriage is sampled at its own arc length, so the formation bends
        // through curves and noses into a platform instead of sliding rigidly.
        const consist = consists[pose.railway]!;
        const colour = railwayColors[pose.railway] ?? 0;
        const dir = pose.direction;
        const lateral = consist.widthM * TRACK_OFFSET_WIDTHS;

        for (let i = 0; i < consist.cars; i++) {
          // The formation straddles the reported position, so `carOffsetM` is
          // signed towards the front and `dir` turns it into arc space.
          const centre = pose.arc + dir * carOffsetM(consist, i);
          carriagePose(
            network,
            pose.railway,
            centre,
            consist.carLengthM * 0.5,
            dir,
            car,
          );
          const dx = car.dx;
          const dz = car.dz;

          // Left of travel. Render space is x=East, y=Up, z=South, so
          // left = up x forward = (dz, -dx). Facing north (0,-1) that gives
          // (-1, 0), which is west — correct.
          const o = cars * 12;
          carData[o] = car.x + dz * lateral;
          carData[o + 1] = car.y;
          carData[o + 2] = car.z - dx * lateral;
          carData[o + 3] = colour;
          carData[o + 4] = dx;
          carData[o + 5] = dz;
          carData[o + 6] = consist.carLengthM * 0.5;
          carData[o + 7] = consist.widthM * 0.5;
          carData[o + 8] = consist.heightM;
          carData[o + 9] = car.slope;
          cars++;
        }
        continue;
      }

      const o = count * 8;
      instanceData[o] = pose.x;
      instanceData[o + 1] = pose.y;
      instanceData[o + 2] = pose.z;
      instanceData[o + 3] = railwayColors[pose.railway] ?? 0;
      instanceData[o + 4] = pose.dwelling ? 1 : 0;
      count++;
    }
    renderer.updateTrains(instanceData, count);
    renderer.updateCars(carData, cars);

    // One continuous world: the complex fades up as the camera closes in and the
    // network map fades back, with no mode switch anywhere.
    const d = camera.current.distance;
    const tier =
      1 -
      Math.min(
        1,
        Math.max(
          0,
          (d - TIER.complexNear) / (TIER.complexFar - TIER.complexNear),
        ),
      );
    renderer.complexOpacity = tier * tier * (3 - 2 * tier);
    renderer.focusDistance = d;
    labels.setComplexOpacity(renderer.complexOpacity);
    updateComplexVisibility(camera.current.targetX, camera.current.targetZ);

    const viewProj = camera.computeViewProj(width / height);
    renderer.render(
      viewProj,
      width,
      height,
      renderer.complexOpacity,
      camera.eye,
    );
    // After render, using the same matrix: a label projected from last frame's
    // camera visibly trails its dot whenever the view is moving.
    //
    // In CSS pixels, not the device pixels the canvas is sized in. Labels are
    // positioned with a CSS transform, so handing this the drawing-buffer size
    // puts every one of them at dpr times its correct offset — on a 2× display
    // that scatters them off towards the bottom-right of the screen, nowhere
    // near the station they name.
    labels.update(
      viewProj,
      camera.eye,
      canvas.clientWidth,
      canvas.clientHeight,
    );

    uiAccumulator += dt;
    if (uiAccumulator > 0.1) {
      uiAccumulator = 0;
      ui.sync();
      ui.setTrainCount(count, network.trainCount);
    }

    requestAnimationFrame(frame);
  };

  requestAnimationFrame(frame);
}

main().catch(err => {
  const boot = document.querySelector('#boot');
  if (boot) boot.textContent = `Failed to start:\n${err.message}`;
  throw err;
});
