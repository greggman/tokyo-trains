/**
 * Station name labels, as DOM over the canvas.
 *
 * DOM rather than rendered glyphs because text is the one thing the browser is
 * unambiguously better at: real font hinting, real CJK shaping, real subpixel
 * positioning, and no glyph atlas to build for a script with thousands of
 * characters. The cost is a style write per visible label per frame, which for a
 * few dozen elements is nothing.
 *
 * Elements are **pooled**. There are 1774 station areas and never more than
 * MAX_LABELS on screen, so creating one node per station would put 1700-odd idle
 * elements in the document for the browser to walk on every layout. The pool
 * grows to the high-water mark and stops.
 *
 * Which stations get labelled is a function of importance and distance, so the
 * set thins out to the national hubs when zoomed out to the whole region and
 * fills in as the camera closes on somewhere.
 */

export interface StationArea {
  x: number;
  z: number;
  /** How many railways meet here. The general importance signal. */
  lines: number;
  /** Named in data/curated/major-stations.json — labelled at every zoom. */
  major: boolean;
  /**
   * Every name this cluster's members go by, most-used first.
   *
   * Usually one. A 320 m clustering radius merges genuinely distinct adjacent
   * stations, so 77 of 1840 areas carry two or more — 新宿西口 and 西武新宿 are
   * 130 m apart, and 仲御徒町 / 上野広小路 / 上野御徒町 / 御徒町 is a real
   * four-station interchange. Keeping only the first would drop the others on a
   * tie broken by nothing but processing order.
   */
  ja: string[];
  en: string[];
  /** Railway indices serving this area, for legend filtering. */
  railways: number[];
}

export type Language = 'ja' | 'en';

/**
 * Never draw more than this many at once.
 *
 * Well below what would fit: past a few dozen names the map stops being a map
 * and becomes a word cloud, and the labels start colliding faster than the
 * de-collision pass can reject them.
 */
const MAX_LABELS = 44;

/**
 * How far away a station stays labelled, in metres, as a function of how many
 * railways meet there: `RANGE_PER_LINE * lines ** RANGE_EXPONENT`.
 *
 * Superlinear so importance beats proximity by a wide margin — a one-line halt
 * is labelled from 1.5 km, a five-line interchange from 20 km. The zoomed-all-
 * the-way-out view is 42 km up, where nothing clears the bar and only the
 * curated hubs are left, which is the intent.
 */
const RANGE_PER_LINE = 1500;
const RANGE_EXPONENT = 1.6;

/**
 * Multiplier applied to that range while the legend is filtered.
 *
 * Filtering to one company is a statement about what the map is now *for*, and
 * its stations are the subject whatever their interchange count. Without this,
 * narrowing to the Odakyu line — almost all of whose stops serve one railway —
 * leaves two labels on a screen with nothing else competing for the space.
 */
const FILTERED_RANGE_BOOST = 4;

/**
 * Names to show for one cluster before giving up.
 *
 * Two covers all but eight areas. Past three the label stops being a label.
 */
const MAX_NAMES_PER_LABEL = 3;

/**
 * Rough half-width of a label, in pixels, from its text.
 *
 * Estimated rather than measured: `getBoundingClientRect` on every candidate
 * every frame would force a layout per label. The constants are per-character
 * advances at the two font sizes in use — CJK is close to square, latin about
 * half — and only feed de-collision, where being a few pixels out costs nothing.
 * A fixed width was wrong in both directions: it let "Meiji-jingumae 'Harajuku'"
 * overlap its neighbours and kept short names further apart than they needed.
 */
function halfWidthOf(text: string, major: boolean): number {
  let width = 0;
  for (const ch of text)
    width += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.52;
  return (width * (major ? 13 : 11)) / 2;
}

const LABEL_HALF_HEIGHT = 11;
/** Used where a label's own text is not known yet, as a conservative stand-in. */
const LABEL_HALF_WIDTH = 46;

/**
 * Two clusters sharing a name within this many **metres** are the same station.
 *
 * The 320 m clustering radius splits some big interchanges across two areas —
 * Shinjuku and Tokyo both come through twice — so the same station can reach the
 * placement pass more than once. Bounded rather than suppressed outright because
 * Kanto does contain genuinely different stations that share a name, and those
 * deserve both labels.
 *
 * In world space, not screen space. A pixel radius holds only at the zoom it was
 * tuned at: the two halves of Shinjuku are 300 m apart, which is under any
 * sensible pixel threshold when zoomed out and far over it once you are close
 * enough to read the station — so "Shinjuku" appeared twice exactly when the
 * label mattered most.
 *
 * Matched on the *Japanese* name whatever language is displayed: OSM romanises
 * the two halves of Tokyo differently, as "Tōkyō" and "Tokyo", so comparing
 * display text would let that pair through as two distinct places.
 */
const DUPLICATE_RADIUS_M = 700;

interface Candidate {
  area: StationArea;
  screenX: number;
  screenY: number;
  depth: number;
  priority: number;
  text: string;
  halfWidth: number;
}

export class StationLabels {
  private readonly host: HTMLElement;
  private readonly pool: HTMLElement[] = [];
  private areas: StationArea[] = [];
  private language: Language = 'en';
  /** Railways currently shown, or null for all of them. */
  private visibleRailways: Set<number> | null = null;

  private readonly candidates: Candidate[] = [];
  private readonly placed: Candidate[] = [];
  /** Screen rectangles the UI already owns; nothing is labelled underneath one. */
  private obstacles: DOMRect[] = [];

  constructor(host: HTMLElement) {
    this.host = host;
  }

  /**
   * Re-measure the panels labels must keep clear of.
   *
   * The panels are drawn above the label layer, so a name that lands under one
   * is not merely hidden — it is *half* hidden, clipped mid-word at the panel's
   * edge, which reads as a rendering fault. Better to drop it and let the next
   * candidate have the space.
   *
   * Measured on demand rather than per frame: `getBoundingClientRect` forces a
   * synchronous layout, and these only move when the window resizes or a
   * disclosure opens.
   */
  refreshObstacles(): void {
    this.obstacles = [...document.querySelectorAll('.panel')].map(el =>
      el.getBoundingClientRect(),
    );
  }

  setAreas(areas: StationArea[]): void {
    this.areas = areas;
  }

  setLanguage(language: Language): void {
    this.language = language;
  }

  /** Restrict labels to areas served by at least one of these railways. */
  setVisibleRailways(railways: Set<number> | null): void {
    this.visibleRailways = railways;
  }

  /** A cluster's names in the chosen language, joined. */
  private textFor(area: StationArea): string {
    const names = this.language === 'ja' ? area.ja : area.en;
    return names.slice(0, MAX_NAMES_PER_LABEL).join(' · ');
  }

  private element(index: number): HTMLElement {
    let el = this.pool[index];
    if (!el) {
      el = document.createElement('div');
      el.className = 'station-label';
      this.host.appendChild(el);
      this.pool[index] = el;
    }
    return el;
  }

  /**
   * Reposition every label for this frame.
   *
   * Run every frame, not throttled: a label that updates at 10 Hz visibly
   * detaches from its dot the moment the camera moves, which is exactly when
   * anyone is looking at it. Projecting 1774 points is a few tens of
   * microseconds; the DOM writes are bounded by MAX_LABELS.
   */
  update(
    viewProj: Float64Array,
    eye: Float64Array,
    /** Viewport width in **CSS** pixels — these are positioned by CSS transform. */
    width: number,
    /** Viewport height in CSS pixels. */
    height: number,
    verticalScale: number,
  ): void {
    const candidates = this.candidates;
    candidates.length = 0;

    const eyeX = eye[0]!;
    const eyeY = eye[1]!;
    const eyeZ = eye[2]!;

    for (const area of this.areas) {
      if (
        this.visibleRailways !== null &&
        !area.railways.some(r => this.visibleRailways!.has(r))
      ) {
        continue;
      }

      const dx = area.x - eyeX;
      const dz = area.z - eyeZ;
      const distance = Math.sqrt(dx * dx + eyeY * eyeY + dz * dz);

      const range = area.major
        ? Infinity
        : RANGE_PER_LINE *
          area.lines ** RANGE_EXPONENT *
          (this.visibleRailways === null ? 1 : FILTERED_RANGE_BOOST);
      if (distance > range) continue;

      // Station markers sit on the ground plane, so the label follows the same
      // vertical exaggeration the rest of the scene uses — otherwise it drifts
      // off its dot the moment depth is exaggerated.
      const wx = area.x;
      const wy = 0 * verticalScale;
      const wz = area.z;

      const clipW =
        viewProj[3]! * wx +
        viewProj[7]! * wy +
        viewProj[11]! * wz +
        viewProj[15]!;
      if (clipW <= 1e-6) continue; // behind the eye

      const clipX =
        viewProj[0]! * wx +
        viewProj[4]! * wy +
        viewProj[8]! * wz +
        viewProj[12]!;
      const clipY =
        viewProj[1]! * wx +
        viewProj[5]! * wy +
        viewProj[9]! * wz +
        viewProj[13]!;

      const ndcX = clipX / clipW;
      const ndcY = clipY / clipW;
      if (ndcX < -1.05 || ndcX > 1.05 || ndcY < -1.05 || ndcY > 1.05) continue;

      const screenX = (ndcX * 0.5 + 0.5) * width;
      const screenY = (0.5 - ndcY * 0.5) * height;
      if (this.underPanel(screenX, screenY)) continue;

      const text = this.textFor(area);
      candidates.push({
        area,
        screenX,
        screenY,
        depth: distance,
        priority: (area.major ? 1000 : 0) + area.lines,
        text,
        halfWidth: halfWidthOf(text, area.major),
      });
    }

    // Most important first, nearest breaking ties, so de-collision drops the
    // less useful label rather than whichever happened to be built first.
    candidates.sort((a, b) =>
      b.priority !== a.priority ? b.priority - a.priority : a.depth - b.depth,
    );

    const placed = this.placed;
    placed.length = 0;
    for (const candidate of candidates) {
      if (placed.length >= MAX_LABELS) break;
      let collides = false;
      for (const other of placed) {
        // Overlap, using each label's own estimated width rather than one fixed
        // figure — "Shinjuku-nishiguchi · Seibu-Shinjuku" needs several times the
        // room of "Ueno".
        if (
          Math.abs(candidate.screenX - other.screenX) <
            candidate.halfWidth + other.halfWidth &&
          Math.abs(candidate.screenY - other.screenY) < LABEL_HALF_HEIGHT * 2
        ) {
          collides = true;
          break;
        }
        // The same station reached twice through two clusters. Compared in world
        // space and on the primary Japanese name; see DUPLICATE_RADIUS_M.
        if (
          candidate.area.ja[0] === other.area.ja[0] &&
          Math.hypot(
            candidate.area.x - other.area.x,
            candidate.area.z - other.area.z,
          ) < DUPLICATE_RADIUS_M
        ) {
          collides = true;
          break;
        }
      }
      if (!collides) placed.push(candidate);
    }

    for (let i = 0; i < placed.length; i++) {
      const {area, screenX, screenY, text} = placed[i]!;
      const el = this.element(i);
      if (el.textContent !== text) el.textContent = text;
      el.classList.toggle('major', area.major);
      // translate(-50%, ...) centres the label on its dot without measuring it,
      // which would force a layout for every label on every frame.
      el.style.transform = `translate(${screenX.toFixed(1)}px, ${screenY.toFixed(1)}px) translate(-50%, -160%)`;
      el.style.display = '';
    }
    for (let i = placed.length; i < this.pool.length; i++) {
      const el = this.pool[i]!;
      if (el.style.display !== 'none') el.style.display = 'none';
    }
  }

  /**
   * Would a label anchored here overlap a panel?
   *
   * Tested against the label's own extent, not just its anchor point, so a name
   * is dropped before its first character slides under an edge.
   */
  private underPanel(screenX: number, screenY: number): boolean {
    for (const rect of this.obstacles) {
      if (
        screenX + LABEL_HALF_WIDTH > rect.left &&
        screenX - LABEL_HALF_WIDTH < rect.right &&
        screenY + LABEL_HALF_HEIGHT > rect.top &&
        screenY - LABEL_HALF_HEIGHT * 3 < rect.bottom
      ) {
        return true;
      }
    }
    return false;
  }

  /** Labels currently on screen. Exercised by the visual harness. */
  get visibleCount(): number {
    return this.placed.length;
  }
}
