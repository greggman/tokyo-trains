/**
 * Orbit camera with critically damped smoothing.
 *
 * There is one motion model and no animation system: every input — a drag, a
 * wheel, inertia, "fly to Shinjuku" — sets `desired`, and `update` eases
 * `current` toward it. That is why a programmatic flight and a user drag feel
 * identical, and why neither can fight the other.
 */
import * as mat4 from '../core/math/mat4.ts';

export interface CameraPose {
  /** Orbit target, ENU metres. */
  targetX: number;
  targetY: number;
  targetZ: number;
  /** Distance from target, metres. */
  distance: number;
  /** Radians; 0 looks north. */
  yaw: number;
  /** Radians; 0 is horizontal, +PI/2 is straight down. */
  pitch: number;
}

const MIN_DISTANCE = 200;
const MAX_DISTANCE = 400_000;
/**
 * Pitch runs from straight down to straight up, so the camera can be flown
 * under the city and look back at the underside of it. That is the whole point
 * of an x-ray: a station complex stacked four levels deep reads quite
 * differently from below.
 *
 * The margin at each end is because `lookAt` has world-up for its up vector,
 * and at exactly +/- a quarter turn the view direction is parallel to it and
 * the basis collapses.
 */
const MAX_PITCH = Math.PI / 2 - 0.001;
const MIN_PITCH = -MAX_PITCH;

/** Higher converges faster. ~10 settles in a few hundred ms without overshoot. */
const LAMBDA = 11;

function shortestAngle(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export class OrbitCamera {
  readonly current: CameraPose;
  readonly desired: CameraPose;

  fovY = (50 * Math.PI) / 180;
  near = 20;

  private readonly viewMatrix = mat4.create();
  private readonly projMatrix = mat4.create();
  readonly viewProj = mat4.create();

  /** Eye position in world metres, recomputed each update. */
  readonly eye = new Float64Array(3);

  private readonly forwardVec = new Float64Array(3);
  private readonly rightVec = new Float64Array(3);

  constructor(initial: CameraPose) {
    this.current = {...initial};
    this.desired = {...initial};
  }

  /**
   * The camera's z axis: unit, from the eye towards the target.
   *
   * Here rather than re-derived by whoever needs it, so there is one statement
   * of which way the camera faces and it cannot drift from the one `update`
   * uses. That builds the eye as
   * target + distance * (cos pitch sin yaw, sin pitch, cos pitch cos yaw), so
   * looking the other way is the negative of that offset — already unit length,
   * since cos^2 + sin^2 does the normalising for us.
   *
   * Reads `desired` for the same reason `groundPointAt` does: input should
   * compose into where the camera is going, not into wherever the spring has
   * got to.
   */
  forwardAxis(): Float64Array {
    const d = this.desired;
    const cosPitch = Math.cos(d.pitch);
    this.forwardVec[0] = -cosPitch * Math.sin(d.yaw);
    this.forwardVec[1] = -Math.sin(d.pitch);
    this.forwardVec[2] = -cosPitch * Math.cos(d.yaw);
    return this.forwardVec;
  }

  /**
   * The camera's x axis: unit, pointing right.
   *
   * forward x world-up, which cancels the pitch entirely and leaves no y. The
   * camera never rolls, so right is always level however far it is tipped over.
   */
  rightAxis(): Float64Array {
    const d = this.desired;
    this.rightVec[0] = Math.cos(d.yaw);
    this.rightVec[1] = 0;
    this.rightVec[2] = -Math.sin(d.yaw);
    return this.rightVec;
  }

  clamp(pose: CameraPose): void {
    pose.distance = Math.min(
      MAX_DISTANCE,
      Math.max(MIN_DISTANCE, pose.distance),
    );
    pose.pitch = Math.min(MAX_PITCH, Math.max(MIN_PITCH, pose.pitch));
  }

  /** Jump both current and desired — for initial framing, not for navigation. */
  snapTo(pose: Partial<CameraPose>): void {
    Object.assign(this.desired, pose);
    this.clamp(this.desired);
    Object.assign(this.current, this.desired);
  }

  /**
   * Frame-rate independent exponential smoothing. Using `1 - exp(-lambda * dt)`
   * rather than a fixed per-frame fraction means a 30 Hz and a 144 Hz display
   * settle over the same wall-clock time.
   */
  update(dt: number): void {
    const k = 1 - Math.exp(-LAMBDA * Math.min(dt, 0.1));
    const c = this.current;
    const d = this.desired;

    this.clamp(d);

    c.targetX += (d.targetX - c.targetX) * k;
    c.targetY += (d.targetY - c.targetY) * k;
    c.targetZ += (d.targetZ - c.targetZ) * k;
    // Distance eases in log space so zooming feels the same at every scale.
    c.distance = Math.exp(
      Math.log(c.distance) + (Math.log(d.distance) - Math.log(c.distance)) * k,
    );
    c.yaw += shortestAngle(c.yaw, d.yaw) * k;
    c.pitch += (d.pitch - c.pitch) * k;
    this.clamp(c);

    const cosPitch = Math.cos(c.pitch);
    this.eye[0] = c.targetX + c.distance * cosPitch * Math.sin(c.yaw);
    this.eye[1] = c.targetY + c.distance * Math.sin(c.pitch);
    this.eye[2] = c.targetZ + c.distance * cosPitch * Math.cos(c.yaw);
  }

  /**
   * View-projection in absolute ENU metres.
   *
   * No camera-relative rebasing, deliberately. This world is ~200 km across with
   * the origin at its centre, so the worst-case f32 resolution is 0.6 mm at
   * Ikebukuro (where a pixel is ~190 mm at complex zoom) and 13 mm at the far
   * corner of the Kanto view (where a pixel is ~93 m). Those are margins of 300x
   * and 7000x, so rebasing would buy nothing and cost a coordinate system.
   *
   * The matrix is built in f64 here and narrowed on upload, so the large-value
   * cancellation happens in double precision where it is exact.
   *
   * This stops being true if the world ever grows past a few thousand km or the
   * origin moves off-centre — a nationwide view, say. That is the trigger to
   * revisit, not a vague future.
   */
  computeViewProj(aspect: number): Float64Array {
    const c = this.current;
    const target: [number, number, number] = [c.targetX, c.targetY, c.targetZ];

    mat4.lookAt(this.viewMatrix, this.eye, target, [0, 1, 0]);
    // Near plane scales with distance so depth precision follows the subject.
    mat4.perspective(
      this.projMatrix,
      this.fovY,
      aspect,
      Math.max(this.near, c.distance * 0.002),
    );
    mat4.multiply(this.viewProj, this.projMatrix, this.viewMatrix);
    return this.viewProj as Float64Array;
  }

  /**
   * Where the ray through a normalised device coordinate meets a horizontal
   * plane, or null if it never does (looking at or above the horizon).
   *
   * Built from the camera basis rather than an inverted view-projection: fewer
   * operations, no matrix inverse to write, and it cannot drift out of step with
   * `computeViewProj` because both derive from the same pose.
   *
   * Reads `desired`, not `current`, so a burst of wheel ticks composes into one
   * motion instead of each tick fighting where the spring happens to be.
   */
  groundPointAt(
    ndcX: number,
    ndcY: number,
    aspect: number,
    planeY: number,
  ): [number, number, number] | null {
    const d = this.desired;
    const cosPitch = Math.cos(d.pitch);
    const eyeX = d.targetX + d.distance * cosPitch * Math.sin(d.yaw);
    const eyeY = d.targetY + d.distance * Math.sin(d.pitch);
    const eyeZ = d.targetZ + d.distance * cosPitch * Math.cos(d.yaw);

    let fx = d.targetX - eyeX;
    let fy = d.targetY - eyeY;
    let fz = d.targetZ - eyeZ;
    const flen = Math.hypot(fx, fy, fz) || 1;
    fx /= flen;
    fy /= flen;
    fz /= flen;

    // right = normalize(forward x worldUp); worldUp is (0,1,0) so y falls out.
    let rx = -fz;
    let rz = fx;
    const rlen = Math.hypot(rx, rz) || 1;
    rx /= rlen;
    rz /= rlen;

    // up = right x forward, expanded with right.y == 0.
    const upX = -rz * fy;
    const upY = rz * fx - rx * fz;
    const upZ = rx * fy;

    const tanHalf = Math.tan(this.fovY / 2);
    const sx = ndcX * tanHalf * aspect;
    const sy = ndcY * tanHalf;

    const dirX = fx + rx * sx + upX * sy;
    const dirY = fy + upY * sy;
    const dirZ = fz + rz * sx + upZ * sy;

    if (Math.abs(dirY) < 1e-6) return null;
    const t = (planeY - eyeY) / dirY;
    if (t <= 0) return null;

    return [eyeX + dirX * t, planeY, eyeZ + dirZ * t];
  }
}
