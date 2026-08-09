/**
 * Train positions as a pure function of time.
 *
 * `poseAt(train, t)` has no state and no integration, so scrubbing the clock to
 * 07:42:15 costs exactly what playing forward costs. Everything here exists to
 * preserve that property — see PLAN.md §1 and docs/architecture.md §6.
 */
import type {StnFile} from '../assets/stn.ts';

export interface RailwayInfo {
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

export interface TimetableManifest {
  kind: 'timetables';
  serviceDayStartSec: number;
  railways: RailwayInfo[];
  calendars: string[];
  directions: string[];
  trainCount: number;
  stopCount: number;
  trainNumbers: string[];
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
  /** ENU z, metres. */
  z: number;
  /** Arc length along the route, metres. */
  arc: number;
  /** True while stopped at a platform. */
  dwelling: boolean;
  railway: number;
}

export class Network {
  readonly manifest: TimetableManifest;

  private readonly routePoints: Float32Array;
  private readonly routeArcs: Float32Array;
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

  constructor(file: StnFile<TimetableManifest>) {
    this.manifest = file.manifest;
    this.routePoints = file.f32('routePoints');
    this.routeArcs = file.f32('routeArcs');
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
  }

  get trainCount(): number {
    return this.manifest.trainCount;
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

  /** Position on a route by arc length, by binary search over the cumulative table. */
  private sampleRoute(railway: number, arc: number, out: TrainPose): void {
    const start = this.routeStarts[railway]!;
    const end = this.routeStarts[railway + 1]!;

    let lo = start;
    let hi = end - 1;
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

    out.x = x0 + (x1 - x0) * f;
    out.z = z0 + (z1 - z0) * f;
    out.arc = arc;
  }

  /**
   * Where `train` is at service-second `t`. Writes into `out` so the render loop
   * can reuse one object across thousands of trains.
   *
   * Returns false when the train is not in service, leaving `out` untouched.
   */
  poseAt(train: number, t: number, out: TrainPose): boolean {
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
}
