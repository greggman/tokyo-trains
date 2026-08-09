/**
 * M1 — the network view. See PLAN.md §5.
 */
import {loadStn} from './assets/stn.ts';
import type {BasemapManifest} from './assets/stn-format.ts';
import {Renderer, type LineGeometry} from './render/renderer.ts';
import {OrbitCamera} from './scene/camera.ts';
import {Controls} from './scene/controls.ts';
import {
  Network,
  type TimetableManifest,
  type TrainPose,
} from './transit/trains.ts';
import {toServiceMoment, calendarCandidates, DAY_SEC} from './core/time.ts';
import {AppUi, type ClockState, type LegendEntry} from './ui/app.ts';

/** Line widths in pixels, by style category. */
const WIDTH = {coast: 1.5, river: 1.1, lake: 1.2, rail: 1.3, route: 2.6};

/**
 * Opacity by category. The ordering is the whole readability strategy at this
 * tier: scheduled routes read first, other rail sits behind them as network
 * context, water recedes furthest while still shaping the coastline.
 */
const ALPHA = {coast: 0.85, river: 0.6, lake: 0.75, rail: 0.5, route: 1};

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
    starts: Uint32Array;
    manifest: TimetableManifest;
  },
): {geometry: LineGeometry; legend: LegendEntry[]} {
  const styleColors: number[] = [];
  const styleWidths: number[] = [];
  const legend: LegendEntry[] = [];

  for (const s of basemap.manifest.styles) {
    styleColors.push(s.color[0], s.color[1], s.color[2], ALPHA[s.category]);
    styleWidths.push(WIDTH[s.category]);
  }
  // Only rail styles are worth a legend row; water is self-evident.
  for (const s of basemap.manifest.styles) {
    if (s.category === 'rail' && !s.hasSchedule) {
      legend.push({label: s.label, color: s.color, hasSchedule: false});
    }
  }

  // Railways with timetables are drawn from the route geometry instead, so they
  // sit on top and share exactly the polyline the trains run along.
  const routeStyleBase = styleColors.length / 4;
  for (const r of routes.manifest.railways) {
    styleColors.push(r.color[0], r.color[1], r.color[2], ALPHA.route);
    styleWidths.push(WIDTH.route);
    legend.push({
      label: r.labelEn || r.label,
      color: r.color,
      hasSchedule: true,
    });
  }

  const totalPoints = basemap.points.length / 2 + routes.points.length / 2;
  const points = new Float32Array(totalPoints * 2);
  points.set(basemap.points, 0);
  points.set(routes.points, basemap.points.length);
  const routePointOffset = basemap.points.length / 2;

  const segments: number[] = [];
  const segmentStyle: number[] = [];

  const scheduledRailways = new Set(routes.manifest.railways.map(r => r.id));

  for (let i = 0; i + 1 < basemap.starts.length; i++) {
    const style = basemap.styles[i]!;
    const descriptor = basemap.manifest.styles[style];
    // Skip N02 geometry for lines we draw from route data, or they double up.
    if (descriptor?.railway && scheduledRailways.has(descriptor.railway))
      continue;
    for (let p = basemap.starts[i]!; p + 1 < basemap.starts[i + 1]!; p++) {
      segments.push(p);
      segmentStyle.push(style);
    }
  }

  for (let r = 0; r + 1 < routes.starts.length; r++) {
    for (let p = routes.starts[r]!; p + 1 < routes.starts[r + 1]!; p++) {
      segments.push(routePointOffset + p);
      segmentStyle.push(routeStyleBase + r);
    }
  }

  return {
    geometry: {
      points,
      segments: Uint32Array.from(segments),
      segmentStyle: Uint32Array.from(segmentStyle),
      styleColors: Float32Array.from(styleColors),
      styleWidths: Float32Array.from(styleWidths),
    },
    legend,
  };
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
  try {
    renderer = await Renderer.create(canvas);
  } catch (err) {
    fail(
      `WebGPU could not start: ${err instanceof Error ? err.message : String(err)}\n\n` +
        'The WebGL2 fallback is not implemented yet (PLAN.md §2.5).',
    );
  }

  const [basemapFile, timetableFile] = await Promise.all([
    loadStn<BasemapManifest>('/assets/basemap.stn'),
    loadStn<TimetableManifest>('/assets/timetables.stn'),
  ]);

  const network = new Network(timetableFile);

  const {geometry, legend} = buildLineGeometry(
    {
      points: basemapFile.f32('points'),
      starts: basemapFile.u32('starts'),
      styles: basemapFile.u16('styles'),
      manifest: basemapFile.manifest,
    },
    {
      points: timetableFile.f32('routePoints'),
      starts: timetableFile.u32('routeStarts'),
      manifest: timetableFile.manifest,
    },
  );

  renderer.setLines(geometry);
  renderer.initTrains(network.trainCount);

  // --- Clock -----------------------------------------------------------------
  const now = toServiceMoment(new Date());
  const clock: ClockState = {sec: now.sec, day: now.day, rate: 1, live: true};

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
  ui.setLegend(legend, [
    ...timetableFile.manifest.attribution,
    ...basemapFile.manifest.attribution,
  ]);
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
  new Controls(canvas, camera);

  // --- Frame loop ------------------------------------------------------------
  const instanceData = new Float32Array(network.trainCount * 4);
  const pose: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
  const active: number[] = [];
  const railwayColors = timetableFile.manifest.railways.map(r =>
    packColor(r.color),
  );

  // Precompute which calendar each train's railway should use today, so the
  // per-frame filter is an array lookup rather than string work.
  let calendarAllowed = new Uint8Array(network.trainCount);
  let calendarDay = -1;
  const refreshCalendar = () => {
    const candidates = calendarCandidates(clock.day);
    calendarAllowed = new Uint8Array(network.trainCount);
    for (let i = 0; i < network.trainCount; i++) {
      const id = network.calendarOf(i);
      calendarAllowed[i] = candidates.some(c => id.endsWith(`:${c}`)) ? 1 : 0;
    }
    calendarDay = clock.day.getTime();
  };
  refreshCalendar();

  boot.style.display = 'none';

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

    camera.update(dt);

    network.activeTrains(clock.sec, i => calendarAllowed[i] === 1, active);
    let count = 0;
    for (const train of active) {
      if (!network.poseAt(train, clock.sec, pose)) continue;
      instanceData[count * 4] = pose.x;
      instanceData[count * 4 + 1] = pose.z;
      instanceData[count * 4 + 2] = railwayColors[pose.railway] ?? 0;
      instanceData[count * 4 + 3] = pose.dwelling ? 1 : 0;
      count++;
    }
    renderer.updateTrains(instanceData, count);

    const viewProj = camera.computeViewProj(width / height);
    renderer.render(viewProj, width, height, 1);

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
