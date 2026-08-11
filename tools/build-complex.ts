/**
 * Extrude an OSM station complex into x-ray geometry.
 *
 * The audit that shaped this (docs/data-sources.md §3) found the useful mass of
 * Shinjuku is not platform polygons — there are only 36 of those — but 1659
 * `indoor=wall` ways, 696 closed footprints and 2034 footways, nearly all carrying
 * `level`. So walls carry the image, floors give levels their read, and circulation
 * shows how the thing is actually used.
 */
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {geoToEnu} from '../src/core/geo.ts';
import {writeStn, type PendingChunk} from './lib/stn-write.ts';
import {ensureDir, ASSETS, RAW_OSM, CURATED} from './lib/paths.ts';
import {log, bytes} from './lib/http.ts';
import {classify, type Category} from './lib/complex-classify.ts';

interface OsmNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}
interface OsmWay {
  type: 'way';
  id: number;
  nodes: number[];
  tags?: Record<string, string>;
}
interface OsmRelation {
  type: 'relation';
  id: number;
  members: Array<{type: string; ref: number; role: string}>;
  tags?: Record<string, string>;
}
type OsmElement = OsmNode | OsmWay | OsmRelation;

interface SubAreaSpec {
  id: string;
  operator: string;
  kind: string;
  osmStopArea?: string[];
  /** `name|operator` pairs, where the name alone identifies several stations. */
  osmStopAreaOperator?: string[];
  osmOperator?: string[];
  note?: string;
}

interface ComplexSpec {
  id: string;
  title: {ja: string; en: string};
  center: [number, number];
  /** [south, west, north, east]. */
  bbox: [number, number, number, number];
  subAreas: SubAreaSpec[];
  /**
   * Stations inside the box that are *not* part of the complex.
   *
   * A bounding box around a 2.4 km underground network unavoidably contains
   * stations that network does not reach. Naming their stop areas here drops
   * their structure outright, rather than letting it fall into the shared
   * concourse bucket and be presented as part of the complex.
   */
  excluded?: Array<{
    id: string;
    reason: string;
    osmStopArea?: string[];
    osmStopAreaOperator?: string[];
  }>;
}

interface LevelSpec {
  default: {
    metresPerLevelBelow: number;
    metresPerLevelAbove: number;
    floorThickness: number;
    ceilingHeight: number;
  };
  complexes: Record<
    string,
    {subAreas: Record<string, {levelOffsetM?: number}>}
  >;
}

/**
 * Height above its floor at which each category is drawn, in metres.
 *
 * Only the two enclosing categories have any extent: a wall runs from floor to
 * ceiling, an entrance from the street down. Everything else is a line on its
 * floor, so its part's `minY` is exactly the level's height — which is what the
 * depth regression test compares train height against.
 */
const EXTRUSION: Record<Category, {base: number; top: number}> = {
  wall: {base: 0, top: 4.2},
  entrance: {base: 0, top: 3},
  floor: {base: 0, top: 0},
  platform: {base: 0, top: 0},
  footway: {base: 0, top: 0},
  steps: {base: 0, top: 0},
  rail: {base: 0, top: 0},
};

/**
 * Highest OSM level to include. The complex is a station, not the towers built
 * over it; retail floors above this are excluded so they cannot dominate the view.
 */
const MAX_LEVEL = 3;

/**
 * How close a platform must be to a stop node to be attributed to it.
 *
 * Generous, because a stop node sits at one end of a platform that can be 200 m
 * long, and tight enough that neighbouring operators' platforms do not swap.
 */
const PLATFORM_ANCHOR_RADIUS_M = 90;

/**
 * How far an excluded station's claim on unattributed structure reaches.
 *
 * Only applied where the excluded station is also the *nearest* one, so this is
 * a tie-break rather than a radius of deletion.
 */
const EXCLUDED_CLAIM_RADIUS_M = 140;

/** Spacing of the vertical ties that make a wall read as a plane. */
const WALL_TIE_SPACING_M = 6;

/** Height of the platform slab, drawn as a prism so it reads as a solid. */
const PLATFORM_EDGE_LIFT_M = 1.1;

/** `footway=*` values that describe a street rather than a building. */

/**
 * Half-width in metres of the categories that are lines in OSM but volumes in
 * life. A corridor drawn as its centreline says where you can walk but not how
 * much room there is, and at Shinjuku that is most of the information — the
 * difference between a service passage and the main east-west concourse.
 */
const HALF_WIDTH: Partial<Record<Category, number>> = {
  footway: 1.8,
  steps: 1.5,
  // Only used for platforms mapped as a line rather than a footprint — an edge
  // rather than an area. Shinjuku-sanchome's three platforms are all like this,
  // and drew as bare strokes while every closed platform got a solid.
  platform: 2.5,
};

/** Ceiling height of a passage, so a corridor is a volume and not a plate. */
const CORRIDOR_HEIGHT_M = 2.4;

/** Cross-tie spacing along a ribbon, per category. */
const TIE_SPACING_M: Partial<Record<Category, number>> = {
  // Often enough to read as a floor, rarely enough not to become hatching.
  footway: 7,
  // Close enough to read as treads, which is what they are.
  steps: 1.4,
};

function parseLevels(value: string | undefined): number[] {
  if (value === undefined) return [];
  const out = new Set<number>();
  for (const part of value.split(';')) {
    const trimmed = part.trim();
    // Ranges like "1-3"; a leading minus is a sign, not a separator.
    const range = /^(-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)$/.exec(trimmed);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
      continue;
    }
    const n = Number(trimmed);
    if (Number.isFinite(n)) out.add(n);
  }
  return [...out];
}

/**
 * Growable line accumulator; one per (subArea, category) bucket.
 *
 * The x-ray is drawn as edges, not shells. Translucent surfaces read as fog:
 * hundreds of overlapping planes average out into a haze where nothing has a
 * boundary, and the corridors — the part a station is actually *for* — disappear
 * into it entirely. Lines have boundaries by construction, so a wall reads as a
 * wall and a passage reads as a passage.
 *
 * It also removes the need for order-independent transparency: additive lines
 * commute, so there is nothing to sort and no multi-target accumulation pass.
 */
class LineBuilder {
  /** Interleaved xyz. */
  readonly points: number[] = [];
  /** Index of the first point of each segment; the second is always +1. */
  readonly segments: number[] = [];

  private vertex(x: number, y: number, z: number): number {
    const i = this.points.length / 3;
    this.points.push(x, y, z);
    return i;
  }

  /** A segment between two explicit points. */
  edge(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
  ): void {
    if (Math.abs(x1 - x0) + Math.abs(y1 - y0) + Math.abs(z1 - z0) < 1e-6)
      return;
    const a = this.vertex(x0, y0, z0);
    this.vertex(x1, y1, z1);
    this.segments.push(a);
  }

  /** A polyline at one height. */
  polyline(coords: number[], y: number, close = false): void {
    const n = coords.length / 2;
    for (let i = 0; i + 1 < n; i++) {
      this.edge(
        coords[i * 2]!,
        y,
        coords[i * 2 + 1]!,
        coords[(i + 1) * 2]!,
        y,
        coords[(i + 1) * 2 + 1]!,
      );
    }
    if (close && n > 2) {
      this.edge(
        coords[(n - 1) * 2]!,
        y,
        coords[(n - 1) * 2 + 1]!,
        coords[0]!,
        y,
        coords[1]!,
      );
    }
  }

  /**
   * A path widened into a ribbon: both edges, tied across at intervals.
   *
   * OSM records a corridor as its centreline, which says where you can walk but
   * nothing about how much room there is — and at Shinjuku that is most of the
   * information. A single stroke made the main east-west concourse look
   * identical to a service passage.
   *
   * Offsets use the *averaged* normal at each vertex rather than the segment
   * normal, so the two edges stay parallel through a corner instead of pinching
   * shut on the inside and gapping on the outside.
   */
  ribbon(
    coords: number[],
    yStart: number,
    halfWidth: number,
    tieEveryM: number,
    options: {yEnd?: number; height?: number; ties?: boolean} = {},
  ): void {
    const n = coords.length / 2;
    if (n < 2) return;

    // Height along the run, so a stairway climbs between the two levels it
    // joins instead of lying flat on one of them.
    const yEnd = options.yEnd ?? yStart;
    const total: number[] = [0];
    for (let i = 1; i < n; i++) {
      total.push(
        total[i - 1]! +
          Math.hypot(
            coords[i * 2]! - coords[(i - 1) * 2]!,
            coords[i * 2 + 1]! - coords[(i - 1) * 2 + 1]!,
          ),
      );
    }
    const run = total[n - 1]!;
    const heightAt = (i: number) =>
      run > 1e-6 ? yStart + (yEnd - yStart) * (total[i]! / run) : yStart;

    const left: number[] = [];
    const right: number[] = [];
    for (let i = 0; i < n; i++) {
      // Direction into and out of this vertex; ends use whichever exists.
      const prev = i > 0 ? i - 1 : i;
      const next = i < n - 1 ? i + 1 : i;
      let dx = coords[next * 2]! - coords[prev * 2]!;
      let dz = coords[next * 2 + 1]! - coords[prev * 2 + 1]!;
      const length = Math.hypot(dx, dz);
      if (length < 1e-6) {
        dx = 1;
        dz = 0;
      } else {
        dx /= length;
        dz /= length;
      }
      // Perpendicular, in the ground plane.
      const nx = -dz * halfWidth;
      const nz = dx * halfWidth;
      left.push(coords[i * 2]! + nx, coords[i * 2 + 1]! + nz);
      right.push(coords[i * 2]! - nx, coords[i * 2 + 1]! - nz);
    }

    // Both edges, at floor and — where the space has a ceiling — again above it,
    // so a corridor is a volume you could walk through rather than a flat plate.
    const height = options.height ?? 0;
    const rails = (offset: number) => {
      for (const side of [left, right]) {
        for (let i = 0; i + 1 < n; i++) {
          this.edge(
            side[i * 2]!,
            heightAt(i) + offset,
            side[i * 2 + 1]!,
            side[(i + 1) * 2]!,
            heightAt(i + 1) + offset,
            side[(i + 1) * 2 + 1]!,
          );
        }
      }
    };
    rails(0);
    if (height > 0) rails(height);

    // Cross ties, and always at both ends so the ribbon reads as closed. On a
    // stairway these land on the incline and read as treads.
    let since = Infinity;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        since += Math.hypot(
          coords[i * 2]! - coords[(i - 1) * 2]!,
          coords[i * 2 + 1]! - coords[(i - 1) * 2 + 1]!,
        );
      }
      const atEnd = i === 0 || i === n - 1;
      if (!atEnd && (options.ties === false || since < tieEveryM)) continue;
      const y = heightAt(i);
      this.edge(
        left[i * 2]!,
        y,
        left[i * 2 + 1]!,
        right[i * 2]!,
        y,
        right[i * 2 + 1]!,
      );
      if (height > 0) {
        this.edge(
          left[i * 2]!,
          y + height,
          left[i * 2 + 1]!,
          right[i * 2]!,
          y + height,
          right[i * 2 + 1]!,
        );
        // Uprights at the same stations, tying floor to ceiling.
        for (const side of [left, right]) {
          this.edge(
            side[i * 2]!,
            y,
            side[i * 2 + 1]!,
            side[i * 2]!,
            y + height,
            side[i * 2 + 1]!,
          );
        }
      }
      since = 0;
    }
  }

  /**
   * A closed footprint given height: its outline top and bottom, tied by
   * verticals at every corner.
   *
   * What turns a platform from a sticker on the floor into something a train
   * pulls alongside.
   */
  prism(coords: number[], base: number, top: number): void {
    this.polyline(coords, base, true);
    this.polyline(coords, top, true);
    const n = coords.length / 2;
    for (let i = 0; i < n; i++) {
      this.edge(
        coords[i * 2]!,
        base,
        coords[i * 2 + 1]!,
        coords[i * 2]!,
        top,
        coords[i * 2 + 1]!,
      );
    }
  }

  /**
   * A wall: its line at floor and ceiling, tied by verticals.
   *
   * Two rails and a ladder is enough to read as a surface without being one —
   * the eye completes the plane, and the gaps are what let you see through to
   * the level below.
   */
  wall(coords: number[], base: number, top: number, tieEveryM: number): void {
    this.polyline(coords, base);
    this.polyline(coords, top);

    const n = coords.length / 2;
    let since = Infinity;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        since += Math.hypot(
          coords[i * 2]! - coords[(i - 1) * 2]!,
          coords[i * 2 + 1]! - coords[(i - 1) * 2 + 1]!,
        );
      }
      // Always tie the ends; between them only often enough to read as solid.
      if (i === 0 || i === n - 1 || since >= tieEveryM) {
        this.edge(
          coords[i * 2]!,
          base,
          coords[i * 2 + 1]!,
          coords[i * 2]!,
          top,
          coords[i * 2 + 1]!,
        );
        since = 0;
      }
    }
  }

  get isEmpty(): boolean {
    return this.segments.length === 0;
  }
}

async function main(): Promise<void> {
  await ensureDir(ASSETS);

  const complexes = JSON.parse(
    await readFile(join(CURATED, 'complexes.json'), 'utf8'),
  ) as {complexes: ComplexSpec[]};
  const levels = JSON.parse(
    await readFile(join(CURATED, 'levels.json'), 'utf8'),
  ) as LevelSpec;

  for (const complex of complexes.complexes) {
    log(`${complex.id} — ${complex.title.en}`);

    const osm = JSON.parse(
      await readFile(join(RAW_OSM, `${complex.id}.json`), 'utf8'),
    ) as {elements: OsmElement[]};

    // Overpass emits each element twice: once from `out body` with tags, then
    // again from `out skel qt` without them. Taking the last write silently
    // strips the tags off almost everything, so prefer whichever copy has them.
    const nodes = new Map<number, OsmNode>();
    const ways = new Map<number, OsmWay>();
    const relations: OsmRelation[] = [];
    const keepTagged = <T extends {id: number; tags?: Record<string, string>}>(
      map: Map<number, T>,
      el: T,
    ) => {
      const prev = map.get(el.id);
      if (!prev || (!prev.tags && el.tags)) map.set(el.id, el);
    };
    for (const el of osm.elements) {
      if (el.type === 'node') keepTagged(nodes, el);
      else if (el.type === 'way') keepTagged(ways, el);
      else relations.push(el);
    }

    // --- Sub-area assignment -------------------------------------------------
    // A stop_area relation names the operator box a way belongs to; anything not
    // claimed by one is connective tissue, which is most of the interesting part.
    // Operator is matched before name because the bare name "新宿" is shared by
    // JR, Odakyu and Keio — resolving by name alone silently hands every one of
    // them to whichever sub-area was declared last.
    /**
     * A stop area is keyed by name, or by `name|operator` where the name alone
     * is not enough. Tokyo has four stop areas called 東京 — JR East's
     * conventional lines, JR East's Shinkansen, JR Central's Shinkansen and
     * Tokyo Metro — and the operator alone is no better, because JR East also
     * runs 有楽町 and 新橋 inside the same box. Only the pair identifies one.
     */
    const stopAreaOf = new Map<number, string>();
    /** ENU positions of each sub-area's stop nodes, for the fallback below. */
    const stopAreaAnchors = new Map<string, Array<[number, number]>>();
    const byStopAreaName = new Map<string, string[]>();
    const byOperator = new Map<string, string>();
    /** Keyed `name|operator`, for names that several stop areas share. */
    const byStopAreaPair = new Map<string, string>();
    for (const sub of complex.subAreas) {
      for (const name of sub.osmStopArea ?? []) {
        const list = byStopAreaName.get(name);
        if (list) list.push(sub.id);
        else byStopAreaName.set(name, [sub.id]);
      }
      for (const pair of sub.osmStopAreaOperator ?? []) {
        byStopAreaPair.set(pair, sub.id);
      }
      for (const op of sub.osmOperator ?? []) byOperator.set(op, sub.id);
    }

    /**
     * Tags a way inherits from a multipolygon it belongs to.
     *
     * A platform mapped as an area is often a `type=multipolygon` relation: the
     * tags live on the relation and its member ways carry nothing at all. JR's
     * two island platforms at Shibuya are mapped this way, so without this the
     * busiest railway in the complex contributes no platforms whatsoever.
     */
    const inherited = new Map<number, Record<string, string>>();
    for (const rel of relations) {
      const tags = rel.tags ?? {};
      if (tags['type'] !== 'multipolygon') continue;
      if (classify(tags) === null) continue;
      for (const m of rel.members) {
        // Outer rings only: an inner ring is a hole, not another platform.
        if (m.type === 'way' && m.role !== 'inner') inherited.set(m.ref, tags);
      }
    }

    // Ways belonging to a station the curation explicitly excludes.
    const excludedNames = new Set(
      (complex.excluded ?? []).flatMap(e => e.osmStopArea ?? []),
    );
    const excludedPairs = new Set(
      (complex.excluded ?? []).flatMap(e => e.osmStopAreaOperator ?? []),
    );
    const excludedWays = new Set<number>();
    /** Stop-node positions of the excluded stations. */
    const excludedAnchors: Array<[number, number]> = [];

    let ambiguousStopAreas = 0;
    let attributedByPosition = 0;
    let droppedExcluded = 0;
    let inheritedFromRelation = 0;
    for (const rel of relations) {
      const tags = rel.tags ?? {};
      if (tags['public_transport'] !== 'stop_area') continue;

      if (
        excludedNames.has(tags['name'] ?? '') ||
        excludedPairs.has(`${tags['name'] ?? ''}|${tags['operator'] ?? ''}`)
      ) {
        for (const m of rel.members) {
          if (m.type === 'way') excludedWays.add(m.ref);
          if (m.type === 'relation') {
            const inner = relations.find(r => r.id === m.ref);
            for (const im of inner?.members ?? []) {
              if (im.type === 'way') excludedWays.add(im.ref);
            }
          }
          // Where the excluded station is, so its surrounding structure can go
          // with it. Naming its stop area only drops the platforms; the
          // corridors and rooms around them are claimed by nothing and would
          // otherwise land in the shared concourse and be presented as part of
          // the complex.
          if (m.type === 'node') {
            const node = nodes.get(m.ref);
            if (node) {
              const e = geoToEnu(node.lat, node.lon);
              excludedAnchors.push([e.x, e.z]);
            }
          }
        }
        continue;
      }

      const pairKey = `${tags['name'] ?? ''}|${tags['operator'] ?? ''}`;
      let subId =
        byStopAreaPair.get(pairKey) ?? byOperator.get(tags['operator'] ?? '');
      if (!subId) {
        const byName = byStopAreaName.get(tags['name'] ?? '');
        if (byName?.length === 1) {
          subId = byName[0];
        } else if (byName && byName.length > 1) {
          // Ambiguous name and no operator we recognise: leave it as connective
          // tissue rather than guessing an operator box.
          ambiguousStopAreas++;
        }
      }
      if (!subId) continue;
      for (const m of rel.members) {
        if (m.type === 'way') stopAreaOf.set(m.ref, subId);
        // A stop area can list a platform as a relation rather than a way;
        // the assignment has to reach through to that relation's own ways.
        if (m.type === 'relation') {
          const inner = relations.find(r => r.id === m.ref);
          for (const im of inner?.members ?? []) {
            if (im.type === 'way') stopAreaOf.set(im.ref, subId);
          }
        }
        // Remember where the stop area *is*, not only what it lists. See below.
        if (m.type === 'node') {
          const node = nodes.get(m.ref);
          if (node) {
            const e = geoToEnu(node.lat, node.lon);
            const anchors = stopAreaAnchors.get(subId) ?? [];
            anchors.push([e.x, e.z]);
            stopAreaAnchors.set(subId, anchors);
          }
        }
      }
    }

    /**
     * Attribute a platform to the nearest stop area that claims a position.
     *
     * Mappers are inconsistent about whether platform *ways* are members of the
     * stop_area relation. At Shinjuku they mostly are; at Shibuya the JR stop
     * area lists sixteen nodes and no ways at all, and the platforms themselves
     * carry no operator, no name and nothing else to identify them — just
     * `railway=platform`, `level=2`, `train=yes`.
     *
     * Position is the remaining evidence, and for a platform it is good
     * evidence: the stop nodes of a station sit on its own platforms. Applied
     * only to platforms, and only when nothing better identified them.
     */
    /**
     * Is the closest station to this way an excluded one?
     *
     * Compared against the member stop areas rather than judged on distance
     * alone, so a passage running from a member station towards an excluded
     * neighbour is kept until it is genuinely nearer the neighbour.
     */
    const nearestIsExcluded = (coords: Array<[number, number]>): boolean => {
      let bestExcluded = Infinity;
      let bestMember = Infinity;
      for (const [x, z] of coords) {
        for (const [ax, az] of excludedAnchors) {
          bestExcluded = Math.min(bestExcluded, (ax - x) ** 2 + (az - z) ** 2);
        }
        for (const anchors of stopAreaAnchors.values()) {
          for (const [ax, az] of anchors) {
            bestMember = Math.min(bestMember, (ax - x) ** 2 + (az - z) ** 2);
          }
        }
      }
      return (
        bestExcluded < EXCLUDED_CLAIM_RADIUS_M ** 2 && bestExcluded < bestMember
      );
    };

    const nearestStopArea = (
      coords: Array<[number, number]>,
    ): string | undefined => {
      let best = PLATFORM_ANCHOR_RADIUS_M * PLATFORM_ANCHOR_RADIUS_M;
      let found: string | undefined;
      for (const [x, z] of coords) {
        for (const [subId, anchors] of stopAreaAnchors) {
          // Only rescue sub-areas that the relations gave nothing at all.
          //
          // Proximity is weak evidence where stations stack: at Shinjuku the
          // Oedo platform is 38.5 m down and Toei Shinjuku 27.5 m down, almost
          // on top of each other in plan, and letting position add to a sub-area
          // that already had its platform put the wrong one in with it. If the
          // relations named a platform for a sub-area, they are the authority.
          if (servedByRelation.has(subId)) continue;
          for (const [ax, az] of anchors) {
            const d = (ax - x) ** 2 + (az - z) ** 2;
            if (d < best) {
              best = d;
              found = subId;
            }
          }
        }
      }
      return found;
    };

    /** Sub-areas a stop_area relation already gave a platform to. */
    const servedByRelation = new Set<string>();
    for (const way of ways.values()) {
      if (classify(way.tags ?? inherited.get(way.id) ?? {}) !== 'platform') {
        continue;
      }
      const subId = stopAreaOf.get(way.id);
      if (subId) servedByRelation.add(subId);
    }

    const subAreaIds = complex.subAreas.map(s => s.id);
    const fallback = 'concourse';

    // --- Extrude -------------------------------------------------------------
    const levelCfg = levels.default;
    const overrides = levels.complexes[complex.id]?.subAreas ?? {};
    const levelToMetres = (level: number, subId: string): number => {
      const per =
        level < 0 ? levelCfg.metresPerLevelBelow : levelCfg.metresPerLevelAbove;
      return level * per + (overrides[subId]?.levelOffsetM ?? 0);
    };

    const buckets = new Map<string, LineBuilder>();
    const bucketOf = (subId: string, category: Category): LineBuilder => {
      const key = `${subId}|${category}`;
      let b = buckets.get(key);
      if (!b) {
        b = new LineBuilder();
        buckets.set(key, b);
      }
      return b;
    };

    const counts = new Map<string, number>();
    const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
    let skippedNoLevel = 0;
    let skippedOutside = 0;
    let assumedGround = 0;

    const [south, west, north, east] = complex.bbox;
    const inBbox = (lat: number, lon: number) =>
      lat >= south && lat <= north && lon >= west && lon <= east;

    for (const way of ways.values()) {
      if (excludedWays.has(way.id)) {
        droppedExcluded++;
        continue;
      }
      // A way with no useful tags of its own may still be the boundary of a
      // multipolygon that has them.
      let tags = way.tags ?? {};
      let category = classify(tags);
      if (!category) {
        const fromRelation = inherited.get(way.id);
        if (fromRelation) {
          tags = fromRelation;
          category = classify(fromRelation);
          if (category) inheritedFromRelation++;
        }
      }
      if (!category) continue;

      // Above about +3 the geometry stops being station and becomes department
      // store: Lumine and Mylord are mapped up to level 9, which adds 45 m of
      // retail floors on top of the thing we are trying to show.
      let wayLevels = parseLevels(tags['level'] ?? tags['layer']).filter(
        L => L <= MAX_LEVEL,
      );
      if (wayLevels.length === 0) {
        // Track and platforms default to ground; everything else is skipped.
        //
        // At Ikebukuro none of the JR, Tobu or Seibu platforms carries a level
        // at all — they are all at grade, and the mappers left it implicit —
        // so the three biggest railways in the complex contributed nothing.
        // For a platform or a rail, absent means ground and that is nearly
        // always right. For a wall or a corridor it means unmapped, and
        // guessing would put an underground passage on the street.
        if (category !== 'platform' && category !== 'rail') {
          skippedNoLevel++;
          continue;
        }
        wayLevels = [0];
        assumedGround++;
      }

      // Overpass returns whole ways whose nodes were pulled in by recursion, so a
      // single rail line can trail kilometres past the complex. Testing that a way
      // merely touches the bbox is not enough — the geometry has to be clipped, or
      // the model ends up 6 km across instead of 1.5.
      const wayNodes = way.nodes
        .map(ref => nodes.get(ref))
        .filter((n): n is OsmNode => n !== undefined);
      if (!wayNodes.some(n => inBbox(n.lat, n.lon))) {
        skippedOutside++;
        continue;
      }

      let subId = stopAreaOf.get(way.id);

      // Unclaimed structure belongs to whichever station it stands in. If that
      // is one the curation excludes, it is not ours: Ginza-itchome sits
      // between Ginza and Higashi-Ginza, so no bounding box can leave it out.
      if (subId === undefined && excludedAnchors.length > 0) {
        const here = wayNodes.map(n => {
          const e = geoToEnu(n.lat, n.lon);
          return [e.x, e.z] as [number, number];
        });
        if (nearestIsExcluded(here)) {
          droppedExcluded++;
          continue;
        }
      }

      if (subId === undefined && category === 'platform') {
        subId = nearestStopArea(
          wayNodes.map(n => {
            const e = geoToEnu(n.lat, n.lon);
            return [e.x, e.z] as [number, number];
          }),
        );
        if (subId !== undefined) attributedByPosition++;
      }
      subId ??= fallback;
      if (!subAreaIds.includes(subId)) continue;

      const closed =
        way.nodes.length > 3 &&
        way.nodes[0] === way.nodes[way.nodes.length - 1];
      const mesh = bucketOf(subId, category);
      const extent = EXTRUSION[category];

      const project = (n: OsmNode): [number, number] => {
        const e = geoToEnu(n.lat, n.lon);
        return [e.x, e.z];
      };

      // Closed areas are small enough to keep whole or drop whole; open ways are
      // split into the runs that lie inside.
      //
      // Strictly inside. An earlier version carried one node of overshoot at
      // each end so a way reached the boundary rather than stopping short of it,
      // and that pushed track and passages up to 90 m past the authored edge —
      // close enough to Tochomae and Nishi-Shinjuku to look as though those
      // stations were part of the complex, which is the one thing the bbox
      // exists to say they are not.
      let runs: number[][];
      if (closed) {
        if (!wayNodes.every(n => inBbox(n.lat, n.lon))) {
          skippedOutside++;
          continue;
        }
        runs = [wayNodes.flatMap(project)];
      } else {
        runs = [];
        let current: number[] | null = null;
        for (const n of wayNodes) {
          if (inBbox(n.lat, n.lon)) {
            if (!current) {
              current = [];
              runs.push(current);
            }
            current.push(...project(n));
          } else {
            current = null;
          }
        }
      }

      for (const coords of runs) {
        if (coords.length < 4) continue;

        for (const level of wayLevels) {
          const floor = levelToMetres(level, subId);
          const base = floor + extent.base;
          const top = floor + extent.top;

          const halfWidth = HALF_WIDTH[category];
          if (category === 'steps') continue; // handled once, below, as a flight
          if (category === 'wall') {
            mesh.wall(coords, base, top, WALL_TIE_SPACING_M);
          } else if (category === 'platform') {
            // A slab with height, so a train pulls up alongside something.
            if (closed) {
              mesh.prism(coords, top, top + PLATFORM_EDGE_LIFT_M);
            } else {
              mesh.ribbon(coords, top, HALF_WIDTH.platform!, 8, {
                height: PLATFORM_EDGE_LIFT_M,
              });
            }
          } else if (closed && category === 'floor') {
            mesh.polyline(coords, top, true);
          } else if (halfWidth !== undefined) {
            // Circulation is a centreline in OSM and a space in life.
            mesh.ribbon(coords, top, halfWidth, TIE_SPACING_M[category] ?? 6, {
              height: CORRIDOR_HEIGHT_M,
            });
          } else {
            // Track stays a line: it is one in the source and one on the ground.
            mesh.polyline(coords, top);
          }
          bump(`${subId}|${category}`);
        }

        // A stairway is one object spanning two floors, not one drawing per
        // floor. Emitting it per level laid the same flight flat on each,
        // which is why stairs did not look like stairs.
        if (category === 'steps') {
          const floors = wayLevels.map(level => levelToMetres(level, subId));
          const low = Math.min(...floors);
          const high = Math.max(...floors);
          // `incline` says which way the way's own direction climbs. Most
          // flights here carry it; without it, assume it climbs, which at worst
          // mirrors the flight between the right two floors.
          const climbs = way.tags?.['incline'] !== 'down';
          // An escalator is a moving ramp, so it gets no treads — which also
          // makes the two distinguishable at a glance.
          const escalator = way.tags?.['conveying'] !== undefined;
          mesh.ribbon(
            coords,
            climbs ? low : high,
            HALF_WIDTH.steps!,
            TIE_SPACING_M.steps ?? 1.4,
            {yEnd: climbs ? high : low, ties: !escalator},
          );
          bump(`${subId}|${category}`);
        }
      }
    }

    // --- Entrances -----------------------------------------------------------
    //
    // Mapped as nodes, almost always. The builder reads ways, so every one of
    // them was invisible — 25 at Shibuya, including the New South Exit, which
    // is how the omission was noticed. An entrance is the most useful mark on
    // the whole model: it is where you get in.
    //
    // Drawn as a short post with a cross-bar, because a node has no extent and
    // a single point would not be visible at all.
    let entrances = 0;
    for (const node of nodes.values()) {
      const tags = node.tags ?? {};
      const isEntrance =
        tags['railway'] === 'subway_entrance' ||
        tags['railway'] === 'train_station_entrance' ||
        tags['entrance'] !== undefined;
      if (!isEntrance) continue;
      if (!inBbox(node.lat, node.lon)) continue;

      const here = geoToEnu(node.lat, node.lon);
      if (excludedAnchors.length > 0 && nearestIsExcluded([[here.x, here.z]])) {
        continue;
      }

      const subId = stopAreaOf.get(node.id) ?? fallback;
      if (!subAreaIds.includes(subId)) continue;

      const levelsHere = parseLevels(tags['level'] ?? tags['layer']);
      const floor = levelToMetres(levelsHere[0] ?? 0, subId);
      const top = floor + EXTRUSION.entrance.top;
      const mesh = bucketOf(subId, 'entrance');
      mesh.edge(here.x, floor, here.z, here.x, top, here.z);
      // A bar across the top, so it reads as a marker rather than a stray line.
      const arm = 1.6;
      mesh.edge(here.x - arm, top, here.z, here.x + arm, top, here.z);
      mesh.edge(here.x, top, here.z - arm, here.x, top, here.z + arm);
      entrances++;
      bump(`${subId}|entrance`);
    }
    if (entrances > 0) log(`  ${entrances} entrances`);

    // --- Pack ----------------------------------------------------------------
    interface Part {
      subArea: string;
      category: Category;
      /** Index of the first segment of this part. */
      segmentOffset: number;
      segmentCount: number;
      minY: number;
      maxY: number;
    }

    const points: number[] = [];
    const segments: number[] = [];
    const parts: Part[] = [];

    for (const [key, mesh] of [...buckets].sort()) {
      if (mesh.isEmpty) continue;
      const [subArea, category] = key.split('|') as [string, Category];
      const pointOffset = points.length / 3;
      const segmentOffset = segments.length;

      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < mesh.points.length; i += 3) {
        const y = mesh.points[i + 1]!;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }

      points.push(...mesh.points);
      for (const seg of mesh.segments) segments.push(seg + pointOffset);

      parts.push({
        subArea,
        category,
        segmentOffset,
        segmentCount: segments.length - segmentOffset,
        minY,
        maxY,
      });
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < points.length; i += 3) {
      minX = Math.min(minX, points[i]!);
      maxX = Math.max(maxX, points[i]!);
      minY = Math.min(minY, points[i + 1]!);
      maxY = Math.max(maxY, points[i + 1]!);
      minZ = Math.min(minZ, points[i + 2]!);
      maxZ = Math.max(maxZ, points[i + 2]!);
    }

    const chunks: PendingChunk[] = [
      {name: 'points', fmt: 'f32x3', data: Float32Array.from(points)},
      {name: 'segments', fmt: 'u32', data: Uint32Array.from(segments)},
    ];

    const outPath = join(ASSETS, `complex-${complex.id}.stn`);
    const size = await writeStn(
      outPath,
      {
        kind: 'complex',
        id: complex.id,
        title: complex.title,
        center: complex.center,
        bounds: [minX, minY, minZ, maxX, maxY, maxZ],
        // The stations this complex contains, by name. Hand-authored via the
        // sub-area list — walkable connectivity is not inferrable, which is the
        // whole premise of the complex model — and published so the label layer
        // can stop naming neighbours as though they were members.
        memberStations: [
          ...new Set(
            complex.subAreas.flatMap(s =>
              (s.osmStopArea ?? []).map(name =>
                name.replace(/\s*[（(].*$/, '').trim(),
              ),
            ),
          ),
        ].filter(Boolean),
        subAreas: complex.subAreas.map(s => ({
          id: s.id,
          operator: s.operator,
          kind: s.kind,
          note: s.note ?? '',
        })),
        parts,
        provenance: ['osm'],
        attribution: ['© OpenStreetMap contributors (ODbL)'],
      },
      chunks,
    );

    log(
      `  ${ways.size} unique ways in; skipped ${skippedNoLevel} with no level, ` +
        `${skippedOutside} outside the complex`,
    );

    if (assumedGround > 0) {
      log(
        `  ${assumedGround} platforms and tracks assumed to be at ground ` +
          'level; they carry no level tag',
      );
    }
    if (droppedExcluded > 0) {
      log(
        `  ${droppedExcluded} ways dropped: they belong to a station the ` +
          'curation excludes',
      );
    }
    if (inheritedFromRelation > 0) {
      log(
        `  ${inheritedFromRelation} ways took their tags from a multipolygon ` +
          'they belong to',
      );
    }
    if (attributedByPosition > 0) {
      log(
        `  ${attributedByPosition} platforms attributed by position — their ` +
          'stop_area lists no ways',
      );
    }
    if (ambiguousStopAreas > 0) {
      log(
        `  ${ambiguousStopAreas} stop_areas had an ambiguous name and no known ` +
          'operator — left as connective tissue',
      );
    }
    for (const [k, v] of [...counts].sort()) log(`    ${k.padEnd(34)} ${v}`);
    log(
      `  ${points.length / 3} vertices, ${segments.length} line segments, ` +
        `${parts.length} parts, ${bytes(size)}`,
    );
    log(
      `  extent x[${minX.toFixed(0)}, ${maxX.toFixed(0)}] ` +
        `y[${minY.toFixed(1)}, ${maxY.toFixed(1)}] z[${minZ.toFixed(0)}, ${maxZ.toFixed(0)}]`,
    );
    log(`  -> ${outPath}`);
  }
}

await main();
