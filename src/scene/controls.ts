/**
 * Pointer and touch navigation.
 *
 * Both paths write only to `camera.desired`; the spring in camera.ts does all
 * the motion. That is what makes desktop and mobile feel the same and keeps
 * "fly to" from fighting a drag.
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
  /** Set once a two-finger gesture starts, so it cannot be read as an orbit. */
  private gesture: 'none' | 'orbit' | 'multi' = 'none';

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
    this.gesture = this.pointers.size >= 2 ? 'multi' : 'orbit';
    this.lastCentroid = this.centroid();
    const s = this.spreadAndAngle();
    this.lastSpread = s.spread;
    this.lastAngle = s.angle;
  };

  private readonly onUp = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0) {
      this.gesture = 'none';
      this.lastCentroid = null;
    } else {
      // Re-baseline so removing a finger does not jerk the view.
      this.lastCentroid = this.centroid();
      const s = this.spreadAndAngle();
      this.lastSpread = s.spread;
      this.lastAngle = s.angle;
    }
  };

  /** Pan in the ground plane, scaled by distance so it tracks the cursor. */
  private pan(dxPixels: number, dyPixels: number): void {
    const d = this.camera.desired;
    const scale = (d.distance * 2) / this.canvas.clientHeight;
    const sin = Math.sin(d.yaw);
    const cos = Math.cos(d.yaw);
    // Screen right/up mapped into world XZ, accounting for pitch foreshortening.
    const forwardScale = 1 / Math.max(0.2, Math.sin(d.pitch));
    d.targetX -= (dxPixels * cos - dyPixels * sin * forwardScale) * scale;
    d.targetZ += (dxPixels * sin + dyPixels * cos * forwardScale) * scale;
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
      this.pan(dx, dy);

      this.lastSpread = spread;
      this.lastAngle = angle;
    } else if (this.gesture === 'orbit') {
      // Right or middle button pans on desktop; left button orbits.
      if (e.buttons & 6) {
        this.pan(dx, dy);
      } else {
        d.yaw -= dx * ORBIT_SPEED;
        d.pitch += dy * ORBIT_SPEED;
      }
    }

    this.lastCentroid = centroid;
  };

  private readonly onWheel = (e: WheelEvent) => {
    e.preventDefault();
    // deltaMode 1 is lines, 2 is pages; normalise to something pixel-ish.
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
    this.camera.desired.distance *= Math.exp(e.deltaY * unit * WHEEL_SPEED);
  };
}
