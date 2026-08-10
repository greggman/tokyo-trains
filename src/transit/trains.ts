/**
 * Train positions as a pure function of time.
 *
 * `poseAt(train, t)` has no state and no integration, so scrubbing the clock to
 * 07:42:15 costs exactly what playing forward costs. Everything here exists to
 * preserve that property — see PLAN.md §1 and docs/architecture.md §6.
 */
import type {StnFile} from '../assets/stn.ts';

/**
 * Generating parameters for a fabricated service.
 *
 * Only Toei publishes timetables on the key-free endpoint, so every other Kanto
 * line gets a plausible regular service instead of being left visibly dead. The
 * asset stores these parameters rather than ~50,000 invented trains: it keeps the
 * bundle small, and it means fabricated services cannot be mistaken for measured
 * ones simply by looking at the data.
 */
export interface SyntheticService {
  firstDepartSec: number;
  lastDepartSec: number;
  peakHeadwaySec: number;
  offPeakHeadwaySec: number;
  dwellSec: number;
  /** Seconds for each inter-station run, in station order. */
  runSec: number[];
}

export interface RailwayInfo {
  id: string;
  label: string;
  labelEn: string;
  operator: string;
  color: [number, number, number];
  lengthM: number;
  /** True when the route closes back on itself. */
  isLoop: boolean;
  /** True when `service` is fabricated rather than published. */
  synthetic: boolean;
  /**
   * False when the running order could not be recovered from the source
   * geometry. The track still draws; no trains run on it. See the ordering check
   * in tools/build-timetable.ts.
   */
  hasService: boolean;
  /** Index of this railway's first polyline; serviced railways have exactly one. */
  polylineStart: number;
  polylineCount: number;
  service: SyntheticService | null;
  stations: Array<{
    id: string;
    title: string;
    titleEn: string;
    code: string;
    arc: number;
  }>;
}

export interface TimetableManifest {
  kind: 'timetables';
  serviceDayStartSec: number;
  railways: RailwayInfo[];
  calendars: string[];
  directions: string[];
  trainCount: number;
  stopCount: number;
  trainNumbers: string[];
  /** Display name per clustered station area, parallel to the areaXZ chunk. */
  areaNames: string[];
  /**
   * Other names the same cluster's members go by, most-used first.
   *
   * The 320 m clustering radius merges genuinely distinct adjacent stations, so
   * a cluster can legitimately answer to several names.
   */
  areaNamesAlt: string[][];
  /**
   * The same names romanised, from OSM's `name:en`.
   *
   * Falls back to the Japanese name where OSM has no station within range —
   * about 1% of areas — so this is always the same length and never empty.
   */
  areaNamesEn: string[];
  /** `areaNamesAlt` romanised; falls back to the Japanese name where unmatched. */
  areaNamesAltEn: string[][];
  attribution: string[];
}

/**
 * Comfortable service acceleration, m/s². Real metro stock is around
 * 0.8–1.1 m/s²; the profile below reduces this automatically when a schedule is
 * too tight for it, so it is a ceiling rather than an assumption.
 */
const MAX_ACCEL = 1.0;

export interface TrainPose {
  /** ENU x, metres. */
  x: number;
  /**
   * ENU y, metres. Zero at the surface; negative inside a complex where OSM
   * says the line runs underground. See tools/lib/track-depth.ts.
   */
  y: number;
  /** ENU z, metres. */
  z: number;
  /** Arc length along the route, metres. */
  arc: number;
  /** True while stopped at a platform. */
  dwelling: boolean;
  railway: number;
  /**
   * +1 when the train is running towards increasing arc, -1 towards decreasing.
   *
   * Route arc is a single parameterisation shared by both directions, so without
   * this the renderer cannot tell which way a train faces: it would take the
   * tangent along +arc for everything, drawing down-trains nose-first backwards
   * with their carriages stretching ahead of them instead of trailing behind.
   */
  direction: number;
}

/** One fabricated service, expanded just enough to index into. */
interface SyntheticEntry {
  railway: number;
  departures: Float64Array;
  /** Per direction: arrival and departure offsets per stop, and stop order. */
  dirs: Array<{
    arrive: Float64Array;
    depart: Float64Array;
    station: Uint16Array;
  }>;
  tripSec: number;
  /** First virtual train index for this railway. */
  base: number;
}

/** Reused by `sampleAt` so per-car sampling allocates nothing per frame. */
const SCRATCH: TrainPose = {
  x: 0,
  y: 0,
  z: 0,
  arc: 0,
  dwelling: false,
  railway: 0,
  direction: 1,
};

export class Network {
  readonly manifest: TimetableManifest;

  private readonly routePoints: Float32Array;
  private readonly routeArcs: Float32Array;
  private readonly routeYs: Float32Array;
  private readonly routeStarts: Uint32Array;

  private readonly trainStarts: Uint32Array;
  private readonly trainRailway: Uint8Array;
  private readonly trainCalendar: Uint8Array;
  private readonly stopStation: Uint16Array;
  private readonly stopArrive: Uint32Array;
  private readonly stopDepart: Uint32Array;

  /** Per-railway station arc lookup, flattened for cache friendliness. */
  private readonly stationArcs: Float32Array[];

  /** Trains sorted by first departure, so the active set is a binary search. */
  private readonly byDeparture: Uint32Array;
  private readonly firstDeparture: Uint32Array;
  private readonly lastArrival: Uint32Array;

  /**
   * Synthetic services, expanded just enough to index into.
   *
   * Each direction gets a departure list and per-station time offsets from the
   * start of a trip. A train is then (railway, direction, departure index), and
   * the whole set in service at time t is a contiguous slice of the departure
   * list — a binary search rather than a scan over tens of thousands of trains.
   */
  private readonly synthetic: SyntheticEntry[] = [];

  private readonly realTrainCount: number;
  private readonly totalTrainCount: number;

  constructor(file: StnFile<TimetableManifest>) {
    this.manifest = file.manifest;
    this.routePoints = file.f32('routePoints');
    this.routeArcs = file.f32('routeArcs');
    this.routeYs = file.f32('routeY');
    this.routeStarts = file.u32('routeStarts');
    this.trainStarts = file.u32('trainStarts');
    this.trainRailway = file.u8('trainRailway');
    this.trainCalendar = file.u8('trainCalendar');
    this.stopStation = file.u16('stopStation');
    this.stopArrive = file.u32('stopArrive');
    this.stopDepart = file.u32('stopDepart');

    this.stationArcs = this.manifest.railways.map(r =>
      Float32Array.from(r.stations.map(s => s.arc)),
    );

    const n = this.manifest.trainCount;
    this.firstDeparture = new Uint32Array(n);
    this.lastArrival = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const a = this.trainStarts[i]!;
      const b = this.trainStarts[i + 1]! - 1;
      this.firstDeparture[i] = this.stopDepart[a]!;
      this.lastArrival[i] = this.stopArrive[b]!;
    }

    this.byDeparture = Uint32Array.from(
      Array.from({length: n}, (_, i) => i).sort(
        (a, b) => this.firstDeparture[a]! - this.firstDeparture[b]!,
      ),
    );

    this.realTrainCount = n;
    let base = n;
    for (let r = 0; r < this.manifest.railways.length; r++) {
      const service = this.manifest.railways[r]!.service;
      if (!service || service.runSec.length === 0) continue;

      const stops = service.runSec.length + 1;
      const dirs = [0, 1].map(dir => {
        const arrive = new Float64Array(stops);
        const depart = new Float64Array(stops);
        const station = new Uint16Array(stops);
        let t = 0;
        for (let i = 0; i < stops; i++) {
          // Direction 1 runs the station order backwards, reusing the same
          // per-hop durations in reverse.
          station[i] = dir === 0 ? i : stops - 1 - i;
          if (i > 0) {
            const hop =
              dir === 0
                ? service.runSec[i - 1]!
                : service.runSec[stops - 1 - i]!;
            t += hop;
          }
          arrive[i] = t;
          depart[i] = i === stops - 1 ? t : t + service.dwellSec;
          t = depart[i]!;
        }
        return {arrive, depart, station};
      });

      const tripSec = dirs[0]!.arrive[stops - 1]!;

      const departures: number[] = [];
      for (let t = service.firstDepartSec; t <= service.lastDepartSec; ) {
        departures.push(t);
        t += isPeak(t) ? service.peakHeadwaySec : service.offPeakHeadwaySec;
      }

      this.synthetic.push({
        railway: r,
        departures: Float64Array.from(departures),
        dirs,
        tripSec,
        base,
      });
      base += departures.length * 2;
    }
    this.totalTrainCount = base;
  }

  /** Total including fabricated services. */
  get trainCount(): number {
    return this.totalTrainCount;
  }

  /** Only the published ones. */
  get publishedTrainCount(): number {
    return this.realTrainCount;
  }

  isSynthetic(train: number): boolean {
    return train >= this.realTrainCount;
  }

  railwayOf(train: number): number {
    return this.trainRailway[train]!;
  }

  calendarOf(train: number): string {
    return this.manifest.calendars[this.trainCalendar[train]!] ?? '';
  }

  /**
   * Trains in service at `t`, appended to `out`.
   *
   * Runs every frame while scrubbing, so it is a binary search plus a scan over
   * the departure-sorted order rather than a filter over all 5600 trains.
   */
  activeTrains(
    t: number,
    calendar: (train: number) => boolean,
    out: number[],
  ): void {
    out.length = 0;
    for (let k = 0; k < this.byDeparture.length; k++) {
      const train = this.byDeparture[k]!;
      if (this.firstDeparture[train]! > t) break; // sorted: nothing later can have started
      if (this.lastArrival[train]! < t) continue;
      if (!calendar(train)) continue;
      out.push(train);
    }

    // Synthetic services are regular, so "in service now" is a contiguous slice
    // of the departure list: everything that left within the last trip duration.
    // Two binary searches per railway instead of a scan over ~50,000 trains.
    for (const s of this.synthetic) {
      const lo = lowerBound(s.departures, t - s.tripSec);
      const hi = upperBound(s.departures, t);
      for (let dir = 0; dir < 2; dir++) {
        const dirBase = s.base + dir * s.departures.length;
        for (let i = lo; i < hi; i++) out.push(dirBase + i);
      }
    }
  }

  /** Decompose a virtual train index into its synthetic service. */
  private resolveSynthetic(
    train: number,
  ): {entry: SyntheticEntry; dir: number; departure: number} | null {
    // Few enough railways that a linear scan beats the indirection of a search.
    for (const entry of this.synthetic) {
      const span = entry.departures.length * 2;
      if (train < entry.base || train >= entry.base + span) continue;
      const local = train - entry.base;
      const dir = local < entry.departures.length ? 0 : 1;
      const index = local - dir * entry.departures.length;
      return {entry, dir, departure: entry.departures[index]!};
    }
    return null;
  }

  /**
   * Distance covered after `elapsed` seconds of a run of `distance` metres taking
   * `duration` seconds, under a symmetric trapezoidal speed profile.
   *
   * Linear interpolation reads as obviously wrong — trains visibly ease away from
   * and into platforms — and this is closed-form, so it costs nothing to be right.
   * When the schedule is too tight for MAX_ACCEL the profile degenerates to
   * triangular and the acceleration is whatever the timetable implies.
   */
  static profileDistance(
    distance: number,
    duration: number,
    elapsed: number,
  ): number {
    if (duration <= 0) return distance;
    if (elapsed <= 0) return 0;
    if (elapsed >= duration) return distance;

    const a = MAX_ACCEL;
    const disc = a * a * duration * duration - 4 * a * distance;

    if (disc < 0) {
      // No trapezoid fits: the schedule demands more than MAX_ACCEL can deliver.
      //
      // Constant speed, not a triangular profile. A triangle would satisfy the
      // schedule by peaking at twice the average — 180 km/h on Toei track — when
      // the real explanation is minute-rounded times, not a sprinting train. A
      // train that cannot make the booked time is speed-limited, so the least
      // wrong thing is to run it flat and on time.
      return distance * (elapsed / duration);
    }

    const v = (a * duration - Math.sqrt(disc)) / 2;
    const tAccel = v / a;
    const dAccel = (v * v) / (2 * a);

    if (elapsed < tAccel) return 0.5 * a * elapsed * elapsed;
    if (elapsed <= duration - tAccel) return dAccel + v * (elapsed - tAccel);
    return distance - 0.5 * a * (duration - elapsed) ** 2;
  }

  /**
   * Position on a route at an arbitrary arc length.
   *
   * Public so the renderer can place each carriage of a train independently:
   * sampling per car is what makes a formation articulate through curves instead
   * of sliding as one rigid mark.
   */
  sampleAt(
    railway: number,
    arc: number,
    out: {x: number; y: number; z: number},
  ): void {
    const pose = SCRATCH;
    this.sampleRoute(railway, arc, pose);
    out.x = pose.x;
    out.y = pose.y;
    out.z = pose.z;
  }

  /**
   * Position on a route by arc length, by binary search over the cumulative table.
   *
   * Beyond either end the route is **extrapolated** along its final segment
   * rather than clamped. A train standing at a terminus has most of its
   * formation past the last point of the polyline, and clamping piled every one
   * of those carriages onto the same vertex — where the heading, taken from two
   * samples that had collapsed together, then swung to an arbitrary direction and
   * the tail of the train stuck out sideways.
   */
  private sampleRoute(railway: number, arc: number, out: TrainPose): void {
    // Railways carrying a service always have exactly one polyline; track-only
    // railways may have many, but nothing ever samples those.
    const polyline = this.manifest.railways[railway]!.polylineStart;
    const start = this.routeStarts[polyline]!;
    const end = this.routeStarts[polyline + 1]!;
    const last = end - 1;

    if (end - start < 2) {
      out.x = this.routePoints[start * 2] ?? 0;
      out.y = this.routeYs[start] ?? 0;
      out.z = this.routePoints[start * 2 + 1] ?? 0;
      out.arc = arc;
      return;
    }

    const firstArc = this.routeArcs[start]!;
    const lastArc = this.routeArcs[last]!;

    if (arc < firstArc) {
      this.extrapolate(
        start,
        this.nextDistinct(start, last, 1),
        arc - firstArc,
        out,
      );
      out.arc = arc;
      return;
    }
    if (arc > lastArc) {
      this.extrapolate(
        last,
        this.nextDistinct(last, start, -1),
        arc - lastArc,
        out,
      );
      out.arc = arc;
      return;
    }

    let lo = start;
    let hi = last;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (this.routeArcs[mid]! <= arc) lo = mid;
      else hi = mid;
    }

    const a0 = this.routeArcs[lo]!;
    const a1 = this.routeArcs[hi]!;
    const span = a1 - a0;
    const f = span > 1e-6 ? Math.min(1, Math.max(0, (arc - a0) / span)) : 0;

    const x0 = this.routePoints[lo * 2]!;
    const z0 = this.routePoints[lo * 2 + 1]!;
    const x1 = this.routePoints[hi * 2]!;
    const z1 = this.routePoints[hi * 2 + 1]!;

    const y0 = this.routeYs[lo]!;
    const y1 = this.routeYs[hi]!;

    out.x = x0 + (x1 - x0) * f;
    out.y = y0 + (y1 - y0) * f;
    out.z = z0 + (z1 - z0) * f;
    out.arc = arc;
  }

  /**
   * First index from `from` towards `limit` whose point differs from `from`'s.
   *
   * Route polylines can end in repeated or near-coincident vertices, and taking
   * the immediate neighbour would give a zero-length direction to extrapolate
   * along — the very degeneracy this is meant to avoid.
   */
  private nextDistinct(from: number, limit: number, step: number): number {
    const x = this.routePoints[from * 2]!;
    const z = this.routePoints[from * 2 + 1]!;
    for (let i = from + step; step > 0 ? i <= limit : i >= limit; i += step) {
      const dx = this.routePoints[i * 2]! - x;
      const dz = this.routePoints[i * 2 + 1]! - z;
      if (dx * dx + dz * dz > 1e-6) return i;
    }
    return from;
  }

  /** Continue past `anchor`, away from `inward`, by `distance` metres. */
  private extrapolate(
    anchor: number,
    inward: number,
    distance: number,
    out: TrainPose,
  ): void {
    const x = this.routePoints[anchor * 2]!;
    const z = this.routePoints[anchor * 2 + 1]!;
    const y = this.routeYs[anchor]!;

    let dx = x - this.routePoints[inward * 2]!;
    let dz = z - this.routePoints[inward * 2 + 1]!;
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) {
      out.x = x;
      out.y = y;
      out.z = z;
      return;
    }
    dx /= len;
    dz /= len;

    // `distance` is signed against the route's own direction: negative before
    // the start, positive after the end, and the anchor direction already points
    // outward in both cases.
    const along = Math.abs(distance);
    out.x = x + dx * along;
    out.z = z + dz * along;
    // Height stays level past a terminus; there is nothing to interpolate
    // towards, and sloping off into nowhere would look worse than flat.
    out.y = y;
  }

  /**
   * Where `train` is at service-second `t`. Writes into `out` so the render loop
   * can reuse one object across thousands of trains.
   *
   * Returns false when the train is not in service, leaving `out` untouched.
   */
  poseAt(train: number, t: number, out: TrainPose): boolean {
    if (train >= this.realTrainCount)
      return this.poseAtSynthetic(train, t, out);

    const first = this.trainStarts[train]!;
    const last = this.trainStarts[train + 1]! - 1;
    if (t < this.stopDepart[first]! || t > this.stopArrive[last]!) return false;

    const railway = this.trainRailway[train]!;
    const arcs = this.stationArcs[railway]!;
    out.railway = railway;

    // Locate the call this instant falls in or after.
    let lo = first;
    let hi = last;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.stopArrive[mid]! <= t) lo = mid;
      else hi = mid - 1;
    }

    const arcHere = arcs[this.stopStation[lo]!]!;

    // A stopped train still faces the way it is about to leave, or — at a
    // terminus — the way it arrived.
    const ahead = lo < last ? arcs[this.stopStation[lo + 1]!] : undefined;
    const behind = lo > first ? arcs[this.stopStation[lo - 1]!] : undefined;
    // `|| 1` matters: Math.sign(0) is 0, and a zero direction would cancel the
    // lateral offset and put an opposing pair back on top of each other.
    out.direction =
      (ahead !== undefined && ahead !== arcHere
        ? Math.sign(ahead - arcHere)
        : behind !== undefined
          ? Math.sign(arcHere - behind)
          : 1) || 1;

    // Dwelling at a platform.
    if (t <= this.stopDepart[lo]!) {
      out.dwelling = true;
      this.sampleRoute(railway, arcHere, out);
      return true;
    }

    if (lo >= last) {
      out.dwelling = true;
      this.sampleRoute(railway, arcHere, out);
      return true;
    }

    // Running between two calls.
    const arcNext = arcs[this.stopStation[lo + 1]!]!;
    const depart = this.stopDepart[lo]!;
    const arrive = this.stopArrive[lo + 1]!;
    const signedDistance = arcNext - arcHere;
    const travelled = Network.profileDistance(
      Math.abs(signedDistance),
      arrive - depart,
      t - depart,
    );

    out.dwelling = false;
    this.sampleRoute(
      railway,
      arcHere + Math.sign(signedDistance) * travelled,
      out,
    );
    return true;
  }

  /**
   * Same motion model as a published train, driven by generated times.
   *
   * Deliberately shares `profileDistance` and `sampleRoute` with the real path:
   * if fabricated services moved differently they would read as a separate class
   * of object, and the only honest difference is where the numbers came from.
   */
  private poseAtSynthetic(train: number, t: number, out: TrainPose): boolean {
    const resolved = this.resolveSynthetic(train);
    if (!resolved) return false;

    const {entry, dir, departure} = resolved;
    const rel = t - departure;
    if (rel < 0 || rel > entry.tripSec) return false;

    const {arrive, depart, station} = entry.dirs[dir]!;
    const arcs = this.stationArcs[entry.railway]!;
    out.railway = entry.railway;

    let lo = 0;
    let hi = arrive.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (arrive[mid]! <= rel) lo = mid;
      else hi = mid - 1;
    }

    const arcHere = arcs[station[lo]!]!;
    const ahead = lo + 1 < arrive.length ? arcs[station[lo + 1]!] : undefined;
    const behind = lo > 0 ? arcs[station[lo - 1]!] : undefined;
    // `|| 1` matters: Math.sign(0) is 0, and a zero direction would cancel the
    // lateral offset and put an opposing pair back on top of each other.
    out.direction =
      (ahead !== undefined && ahead !== arcHere
        ? Math.sign(ahead - arcHere)
        : behind !== undefined
          ? Math.sign(arcHere - behind)
          : 1) || 1;

    if (rel <= depart[lo]! || lo >= arrive.length - 1) {
      out.dwelling = true;
      this.sampleRoute(entry.railway, arcHere, out);
      return true;
    }

    const arcNext = arcs[station[lo + 1]!]!;
    const signedDistance = arcNext - arcHere;
    const travelled = Network.profileDistance(
      Math.abs(signedDistance),
      arrive[lo + 1]! - depart[lo]!,
      rel - depart[lo]!,
    );

    out.dwelling = false;
    this.sampleRoute(
      entry.railway,
      arcHere + Math.sign(signedDistance) * travelled,
      out,
    );
    return true;
  }
}

/** Peak-hour test for synthetic headways; seconds since the 03:00 service start. */
function isPeak(sec: number): boolean {
  const hour = ((sec + 3 * 3600) / 3600) % 24;
  return (hour >= 7 && hour < 9.5) || (hour >= 17 && hour < 19.5);
}

/** First index with value >= target. */
function lowerBound(values: Float64Array, target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index with value > target. */
function upperBound(values: Float64Array, target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
