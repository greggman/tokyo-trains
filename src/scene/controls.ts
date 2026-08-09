/**
 * Pointer and touch navigation.
 *
 * Both paths write only to `camera.desired`; the spring in camera.ts does all
 * the motion. That is what makes desktop and mobile feel the same and keeps
 * "fly to" from fighting a drag.
 *
 * Drag pans and shift-drag orbits, matching how map applications behave — this
 * view is a map most of the time, and orbiting is the rarer intent.
 */
import type {OrbitCamera} from './camera.ts';

const ORBIT_SPEED = 0.006;
const WHEEL_SPEED = 0.0016;

interface Pointer {
  x: number;
  y: number;
}

export class Controls {
  private readonly pointers = new Map<number, Pointer>();
  private lastCentroid: Pointer | null = null;
  private lastSpread = 0;
  private lastAngle = 0;
  private gesture: 'none' | 'drag' | 'multi' = 'none';
  /** World point held under the cursor for the duration of a drag. */
  private grab: [number, number, number] | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly camera: OrbitCamera,
  ) {
    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerup', this.onUp);
    canvas.addEventListener('pointercancel', this.onUp);
    canvas.addEventListener('wheel', this.onWheel, {passive: false});
    canvas.addEventListener('contextmenu', e => e.preventDefault());
  }

  private centroid(): Pointer {
    let x = 0;
    let y = 0;
    for (const p of this.pointers.values()) {
      x += p.x;
      y += p.y;
    }
    const n = this.pointers.size || 1;
    return {x: x / n, y: y / n};
  }

  private spreadAndAngle(): {spread: number; angle: number} {
    const list = [...this.pointers.values()];
    const a = list[0];
    const b = list[1];
    if (!a || !b) return {spread: 0, angle: 0};
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return {spread: Math.hypot(dx, dy), angle: Math.atan2(dy, dx)};
  }

  private readonly onDown = (e: PointerEvent) => {
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
    this.gesture = this.pointers.size >= 2 ? 'multi' : 'drag';
    this.lastCentroid = this.centroid();
    const s = this.spreadAndAngle();
    this.lastSpread = s.spread;
    this.lastAngle = s.angle;
    this.grab = this.groundAt(this.lastCentroid.x, this.lastCentroid.y);
  };

  private readonly onUp = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0) {
      this.gesture = 'none';
      this.lastCentroid = null;
      this.grab = null;
    } else {
      // Re-baseline so removing a finger does not jerk the view.
      this.lastCentroid = this.centroid();
      const s = this.spreadAndAngle();
      this.lastSpread = s.spread;
      this.lastAngle = s.angle;
      this.grab = this.groundAt(this.lastCentroid.x, this.lastCentroid.y);
    }
  };

  /** Where a client-space point lands on the ground plane, if anywhere. */
  private groundAt(
    clientX: number,
    clientY: number,
  ): [number, number, number] | null {
    const rect = this.canvas.getBoundingClientRect();
    return this.camera.groundPointAt(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((clientY - rect.top) / rect.height) * 2,
      rect.width / rect.height,
      this.camera.desired.targetY,
    );
  }

  /**
   * Drag the map, not the camera: the point grabbed on pointerdown stays under
   * the cursor, exactly as it does in a map application.
   *
   * This is exact rather than iterative. Translating the orbit target translates
   * the whole camera, so the ground hit under a fixed screen position moves by
   * the same vector — meaning one correction lands it, at any zoom or pitch.
   *
   * The previous pixels-times-a-distance-heuristic drift was most obvious when
   * pitched over: the ground moved several times faster than the cursor.
   */
  private dragTo(clientX: number, clientY: number): boolean {
    if (!this.grab) return false;
    const hit = this.groundAt(clientX, clientY);
    if (!hit) return false;
    const d = this.camera.desired;
    d.targetX += this.grab[0] - hit[0];
    d.targetZ += this.grab[2] - hit[2];
    return true;
  }

  /**
   * Fallback pan for when the cursor ray misses the ground plane — looking at or
   * above the horizon, where there is no anchor to hold on to.
   */
  private pan(dxPixels: number, dyPixels: number): void {
    const d = this.camera.desired;
    const scale = (d.distance * 2) / this.canvas.clientHeight;
    const sin = Math.sin(d.yaw);
    const cos = Math.cos(d.yaw);
    const forwardScale = 1 / Math.max(0.2, Math.sin(d.pitch));
    d.targetX -= (dxPixels * cos - dyPixels * sin * forwardScale) * scale;
    d.targetZ += (dxPixels * sin + dyPixels * cos * forwardScale) * scale;
  }

  private orbit(dxPixels: number, dyPixels: number): void {
    const d = this.camera.desired;
    d.yaw -= dxPixels * ORBIT_SPEED;
    d.pitch += dyPixels * ORBIT_SPEED;
  }

  private readonly onMove = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX;
    p.y = e.clientY;

    const centroid = this.centroid();
    const prev = this.lastCentroid ?? centroid;
    const dx = centroid.x - prev.x;
    const dy = centroid.y - prev.y;

    const d = this.camera.desired;

    if (this.pointers.size >= 2) {
      this.gesture = 'multi';
      const {spread, angle} = this.spreadAndAngle();

      if (this.lastSpread > 0 && spread > 0) {
        d.distance *= this.lastSpread / spread;
      }
      d.yaw += angle - this.lastAngle;
      // Pinch and twist move the camera, so the grabbed point has to be
      // re-anchored against the new pose before the pan correction.
      this.camera.clamp(d);
      if (!this.dragTo(centroid.x, centroid.y)) this.pan(dx, dy);

      this.lastSpread = spread;
      this.lastAngle = angle;
    } else if (this.gesture === 'drag') {
      // Shift, or a right/middle button, switches the drag to orbiting.
      const wantsOrbit = e.shiftKey || (e.buttons & 6) !== 0;
      if (wantsOrbit) {
        this.orbit(dx, dy);
        // Orbiting swung the camera; re-grab so a later pan does not snap.
        this.camera.clamp(d);
        this.grab = this.groundAt(centroid.x, centroid.y);
      } else if (!this.dragTo(centroid.x, centroid.y)) {
        this.pan(dx, dy);
      }
    }

    this.lastCentroid = centroid;
  };

  /**
   * Dolly toward whatever is under the cursor, so zooming acts like a magnifier
   * on the thing being looked at rather than always converging on screen centre.
   *
   * The anchor is the intersection of the cursor ray with the horizontal plane
   * through the orbit target; after scaling the distance, the target is moved so
   * that anchor stays put on screen.
   */
  private readonly onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const d = this.camera.desired;

    // Anchor first: it has to be the point the cursor was over *before* the
    // dolly, or the view drifts toward wherever the new pose happens to look.
    const anchor = this.groundAt(e.clientX, e.clientY);

    // deltaMode 1 is lines, 2 is pages; normalise to something pixel-ish.
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
    const before = d.distance;
    d.distance *= Math.exp(e.deltaY * unit * WHEEL_SPEED);
    this.camera.clamp(d);
    const ratio = d.distance / before;
    if (ratio === 1 || !anchor) return;

    // Keep the anchor fixed: pull the target toward it by the same factor the
    // distance shrank by.
    d.targetX = anchor[0] + (d.targetX - anchor[0]) * ratio;
    d.targetZ = anchor[2] + (d.targetZ - anchor[2]) * ratio;
  };
}
