/**
 * Pointer and touch navigation.
 *
 * Both paths write only to `camera.desired`; the spring in camera.ts does all
 * the motion. That is what makes desktop and mobile feel the same and keeps
 * "fly to" from fighting a drag.
 *
 * Drag pans and shift-drag orbits, matching how map applications behave — this
 * view is a map most of the time, and orbiting is the rarer intent.
 *
 * Touch gets the same four degrees of freedom without a keyboard:
 *
 *   one finger          pan, anchored to the point grabbed
 *   double-tap + slide  zoom, anchored at the tap — the one-handed gesture
 *   two-finger pinch    zoom, anchored between the fingers
 *   two-finger twist    rotate
 *   two-finger drag     tilt
 *
 * Tilt is the one a phone otherwise has no way to reach, and an x-ray of a
 * station complex is unreadable from directly overhead.
 */
import type {OrbitCamera} from './camera.ts';

const ORBIT_SPEED = 0.006;
const WHEEL_SPEED = 0.0016;

/**
 * Double-tap then slide to zoom: how long after a tap a second one counts, and
 * how far the finger may have wandered in between.
 *
 * 300 ms is the usual double-tap window. The slop is generous because a thumb
 * lands in a slightly different place each time and the two taps are meant to
 * feel like one gesture.
 */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 40;
/** A tap is a touch that neither lasted nor travelled. */
const TAP_MAX_MS = 250;
const TAP_MAX_TRAVEL_PX = 12;

/**
 * Radians — well, e-folds — of zoom per pixel of vertical slide.
 *
 * Dragging **down** zooms in, matching the mapping Google Maps uses for the
 * same gesture: the finger pulls the ground towards you. One constant to flip
 * if that ever feels wrong.
 */
const DOUBLE_TAP_ZOOM_SPEED = 0.006;

/**
 * Radians of tilt per pixel of two-finger vertical drag. Slower than mouse
 * orbiting: a thumb travels much further than a mouse for the same intent, and
 * the pitch range is only about 1.5 radians end to end.
 */
const TILT_SPEED = 0.004;

interface Pointer {
  x: number;
  y: number;
}

export class Controls {
  private readonly pointers = new Map<number, Pointer>();
  private lastCentroid: Pointer | null = null;
  private lastSpread = 0;
  private lastAngle = 0;
  private gesture: 'none' | 'drag' | 'multi' | 'tap-zoom' = 'none';

  /** When and where the last tap ended, for spotting a double tap. */
  private lastTapAt = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  /** When and where the current touch went down, for deciding if it was a tap. */
  private downAt = 0;
  private downX = 0;
  private downY = 0;
  /** State of a double-tap slide in progress. */
  private tapZoom: {
    startY: number;
    startDistance: number;
    anchor: [number, number, number] | null;
  } | null = null;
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
    // Touch events as well as pointer events, purely to suppress iOS Safari's
    // selection loupe. `touch-action: none` stops the page zooming and
    // `user-select: none` stops the selection, but the magnifier is raised from
    // the raw touch stream and only a preventDefault there will stop it.
    // Non-passive, or preventDefault is ignored.
    canvas.addEventListener('touchstart', this.onTouch, {passive: false});
    canvas.addEventListener('touchmove', this.onTouch, {passive: false});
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

  /**
   * Suppress the browser's own handling while a double-tap zoom is running.
   *
   * Pointer events drive the gesture; this exists only because the loupe is not
   * reachable from them. Deliberately narrow — preventing every touchstart on
   * the canvas would also work but would suppress far more than intended.
   */
  private readonly onTouch = (e: TouchEvent) => {
    if (this.gesture === 'tap-zoom') e.preventDefault();
  };

  private readonly onDown = (e: PointerEvent) => {
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});

    const now = performance.now();
    this.downAt = now;
    this.downX = e.clientX;
    this.downY = e.clientY;

    // Double tap and slide, the one-handed zoom every map application has.
    // Touch only: a mouse already has the wheel, and a double click that
    // suddenly zoomed on the next mouse move would be a nasty surprise.
    const isDoubleTap =
      e.pointerType === 'touch' &&
      this.pointers.size === 1 &&
      now - this.lastTapAt < DOUBLE_TAP_MS &&
      Math.hypot(e.clientX - this.lastTapX, e.clientY - this.lastTapY) <
        DOUBLE_TAP_SLOP_PX;

    if (isDoubleTap) {
      // Suppress the browser's own double-tap behaviour — selecting a word,
      // and on iOS a page zoom. `touch-action: none` on the canvas stops the
      // zoom, but not the selection, and the selection is what you notice.
      e.preventDefault();
      this.gesture = 'tap-zoom';
      this.tapZoom = {
        startY: e.clientY,
        startDistance: this.camera.desired.distance,
        // Anchored where the tap landed, exactly as the wheel anchors at the
        // cursor, so the thing being zoomed towards stays under the finger.
        anchor: this.groundAt(e.clientX, e.clientY),
      };
      // Consumed: a third tap starts over rather than re-triggering.
      this.lastTapAt = 0;
      this.lastCentroid = this.centroid();
      return;
    }

    this.gesture = this.pointers.size >= 2 ? 'multi' : 'drag';
    this.lastCentroid = this.centroid();
    const s = this.spreadAndAngle();
    this.lastSpread = s.spread;
    this.lastAngle = s.angle;
    this.grab = this.groundAt(this.lastCentroid.x, this.lastCentroid.y);
  };

  private readonly onUp = (e: PointerEvent) => {
    // A tap is a touch that neither lasted long nor travelled far. Only those
    // arm the double tap, so letting go at the end of a pan cannot start one.
    const now = performance.now();
    if (
      e.pointerType === 'touch' &&
      this.gesture !== 'tap-zoom' &&
      now - this.downAt < TAP_MAX_MS &&
      Math.hypot(e.clientX - this.downX, e.clientY - this.downY) <
        TAP_MAX_TRAVEL_PX
    ) {
      this.lastTapAt = now;
      this.lastTapX = e.clientX;
      this.lastTapY = e.clientY;
    }

    this.pointers.delete(e.pointerId);
    this.tapZoom = null;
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

    if (this.gesture === 'tap-zoom' && this.tapZoom) {
      const {startY, startDistance, anchor} = this.tapZoom;
      const before = d.distance;
      d.distance =
        startDistance * Math.exp((e.clientY - startY) * DOUBLE_TAP_ZOOM_SPEED);
      this.camera.clamp(d);
      if (anchor) {
        const ratio = d.distance / before;
        d.targetX = anchor[0] + (d.targetX - anchor[0]) * ratio;
        d.targetZ = anchor[2] + (d.targetZ - anchor[2]) * ratio;
      }
      this.lastCentroid = centroid;
      return;
    }

    if (this.pointers.size >= 2) {
      // Two fingers carry the three gestures a mouse gets from wheel and
      // modifier: pinch zooms, twist rotates, and dragging up or down tilts.
      // Panning stays on one finger so it can never fight them.
      this.gesture = 'multi';
      const {spread, angle} = this.spreadAndAngle();

      // Anchor the pinch between the fingers, exactly as the wheel anchors at
      // the cursor — captured before the pose changes.
      const anchor = this.groundAt(centroid.x, centroid.y);
      const before = d.distance;

      if (this.lastSpread > 0 && spread > 0) {
        d.distance *= this.lastSpread / spread;
      }
      d.yaw += angle - this.lastAngle;
      d.pitch += dy * TILT_SPEED;
      this.camera.clamp(d);

      if (anchor) {
        const ratio = d.distance / before;
        d.targetX = anchor[0] + (d.targetX - anchor[0]) * ratio;
        d.targetZ = anchor[2] + (d.targetZ - anchor[2]) * ratio;
      }

      this.lastSpread = spread;
      this.lastAngle = angle;
    } else if (this.gesture === 'drag') {
      // Shift, or a right/middle button, switches the drag to orbiting.
      const wantsOrbit =
        e.shiftKey || e.ctrlKey || e.metaKey || (e.buttons & 6) !== 0;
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
