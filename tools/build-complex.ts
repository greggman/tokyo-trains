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
import {triangulate} from './lib/triangulate.ts';
import {writeStn, type PendingChunk} from './lib/stn-write.ts';
import {ensureDir, ASSETS, RAW_OSM, CURATED} from './lib/paths.ts';
import {log, bytes} from './lib/http.ts';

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

type Category =
  | 'wall'
  | 'floor'
  | 'platform'
  | 'footway'
  | 'steps'
  | 'rail'
  | 'entrance';

interface SubAreaSpec {
  id: string;
  operator: string;
  kind: string;
  osmStopArea?: string[];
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

/** Vertical extent to give each category, in metres relative to its floor. */
const EXTRUSION: Record<Category, {base: number; top: number}> = {
  wall: {base: 0, top: 4.2},
  floor: {base: -0.6, top: 0},
  platform: {base: -0.6, top: 0},
  footway: {base: -0.1, top: 0},
  steps: {base: -0.2, top: 0},
  rail: {base: -0.15, top: 0},
  entrance: {base: 0, top: 3},
};

/**
 * Highest OSM level to include. The complex is a station, not the towers built
 * over it; retail floors above this are excluded so they cannot dominate the view.
 */
const MAX_LEVEL = 3;

/** Half-width in metres for line-like features extruded into ribbons. */
const RIBBON_WIDTH: Partial<Record<Category, number>> = {
  footway: 1.6,
  steps: 1.8,
  rail: 1.5,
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

function classify(tags: Record<string, string>): Category | null {
  if (tags['indoor'] === 'wall') return 'wall';
  if (
    tags['railway'] === 'platform' ||
    tags['public_transport'] === 'platform'
  ) {
    return 'platform';
  }
  if (tags['railway'] === 'subway_entrance' || tags['entrance'])
    return 'entrance';
  if (tags['highway'] === 'steps') return 'steps';
  if (
    tags['railway'] === 'rail' ||
    tags['railway'] === 'subway' ||
    tags['railway'] === 'light_rail'
  ) {
    return 'rail';
  }
  if (['room', 'area', 'corridor', 'yes'].includes(tags['indoor'] ?? '')) {
    return 'floor';
  }
  if (
    ['footway', 'corridor', 'pedestrian'].includes(tags['highway'] ?? '') &&
    (tags['indoor'] === 'yes' || tags['tunnel'] || tags['level'] !== undefined)
  ) {
    return 'footway';
  }
  return null;
}

/** Growable mesh accumulator; one per (subArea, category) bucket. */
class MeshBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly indices: number[] = [];

  vertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
  ): number {
    const i = this.positions.length / 3;
    this.positions.push(x, y, z);
    this.normals.push(nx, ny, nz);
    return i;
  }

  triangle(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  /** Vertical quad along a segment, for walls. */
  wall(
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    base: number,
    top: number,
  ): void {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) return;
    const nx = -dz / len;
    const nz = dx / len;

    const a = this.vertex(x0, base, z0, nx, 0, nz);
    const b = this.vertex(x1, base, z1, nx, 0, nz);
    const c = this.vertex(x0, top, z0, nx, 0, nz);
    const d = this.vertex(x1, top, z1, nx, 0, nz);
    this.triangle(a, b, c);
    this.triangle(c, b, d);
  }

  /** Horizontal ribbon along a polyline, for walkways and track. */
  ribbon(points: number[], y: number, halfWidth: number): void {
    for (let i = 0; i + 3 < points.length; i += 2) {
      const x0 = points[i]!;
      const z0 = points[i + 1]!;
      const x1 = points[i + 2]!;
      const z1 = points[i + 3]!;
      const dx = x1 - x0;
      const dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      if (len < 1e-6) continue;
      const ox = (-dz / len) * halfWidth;
      const oz = (dx / len) * halfWidth;

      const a = this.vertex(x0 - ox, y, z0 - oz, 0, 1, 0);
      const b = this.vertex(x0 + ox, y, z0 + oz, 0, 1, 0);
      const c = this.vertex(x1 - ox, y, z1 - oz, 0, 1, 0);
      const d = this.vertex(x1 + ox, y, z1 + oz, 0, 1, 0);
      this.triangle(a, b, c);
      this.triangle(c, b, d);
    }
  }

  /** Slab from a closed ring: triangulated top and bottom plus side walls. */
  slab(ring: Float64Array, base: number, top: number): void {
    const tris = triangulate(ring);
    if (tris.length === 0) return;
    const n = ring.length / 2;

    const topStart = this.positions.length / 3;
    for (let i = 0; i < n; i++) {
      this.vertex(ring[i * 2]!, top, ring[i * 2 + 1]!, 0, 1, 0);
    }
    const bottomStart = this.positions.length / 3;
    for (let i = 0; i < n; i++) {
      this.vertex(ring[i * 2]!, base, ring[i * 2 + 1]!, 0, -1, 0);
    }

    for (let i = 0; i < tris.length; i += 3) {
      this.triangle(
        topStart + tris[i]!,
        topStart + tris[i + 1]!,
        topStart + tris[i + 2]!,
      );
      this.triangle(
        bottomStart + tris[i + 2]!,
        bottomStart + tris[i + 1]!,
        bottomStart + tris[i]!,
      );
    }

    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      this.wall(
        ring[i * 2]!,
        ring[i * 2 + 1]!,
        ring[j * 2]!,
        ring[j * 2 + 1]!,
        base,
        top,
      );
    }
  }

  get isEmpty(): boolean {
    return this.indices.length === 0;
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
    const stopAreaOf = new Map<number, string>();
    const byStopAreaName = new Map<string, string[]>();
    const byOperator = new Map<string, string>();
    for (const sub of complex.subAreas) {
      for (const name of sub.osmStopArea ?? []) {
        const list = byStopAreaName.get(name);
        if (list) list.push(sub.id);
        else byStopAreaName.set(name, [sub.id]);
      }
      for (const op of sub.osmOperator ?? []) byOperator.set(op, sub.id);
    }

    let ambiguousStopAreas = 0;
    for (const rel of relations) {
      const tags = rel.tags ?? {};
      if (tags['public_transport'] !== 'stop_area') continue;

      let subId = byOperator.get(tags['operator'] ?? '');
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
      }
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

    const buckets = new Map<string, MeshBuilder>();
    const bucketOf = (subId: string, category: Category): MeshBuilder => {
      const key = `${subId}|${category}`;
      let b = buckets.get(key);
      if (!b) {
        b = new MeshBuilder();
        buckets.set(key, b);
      }
      return b;
    };

    const counts = new Map<string, number>();
    const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
    let skippedNoLevel = 0;
    let skippedOutside = 0;

    const [south, west, north, east] = complex.bbox;
    const inBbox = (lat: number, lon: number) =>
      lat >= south && lat <= north && lon >= west && lon <= east;

    for (const way of ways.values()) {
      const tags = way.tags ?? {};
      const category = classify(tags);
      if (!category) continue;

      // Above about +3 the geometry stops being station and becomes department
      // store: Lumine and Mylord are mapped up to level 9, which adds 45 m of
      // retail floors on top of the thing we are trying to show.
      const wayLevels = parseLevels(tags['level'] ?? tags['layer']).filter(
        L => L <= MAX_LEVEL,
      );
      if (wayLevels.length === 0) {
        skippedNoLevel++;
        continue;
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

      const subId = stopAreaOf.get(way.id) ?? fallback;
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
      // split into the runs that lie inside, with one point of overshoot so they
      // reach the boundary instead of stopping short of it.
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
        for (let i = 0; i < wayNodes.length; i++) {
          const n = wayNodes[i]!;
          if (inBbox(n.lat, n.lon)) {
            if (!current) {
              current = [];
              const prev = wayNodes[i - 1];
              if (prev) current.push(...project(prev));
              runs.push(current);
            }
            current.push(...project(n));
          } else if (current) {
            current.push(...project(n));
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

          if (closed && (category === 'floor' || category === 'platform')) {
            // Drop the duplicated closing vertex before triangulating.
            const ring = new Float64Array(coords.slice(0, coords.length - 2));
            if (ring.length >= 6) mesh.slab(ring, base, top);
          } else if (category === 'wall') {
            for (let i = 0; i + 3 < coords.length; i += 2) {
              mesh.wall(
                coords[i]!,
                coords[i + 1]!,
                coords[i + 2]!,
                coords[i + 3]!,
                base,
                top,
              );
            }
          } else {
            const width = RIBBON_WIDTH[category] ?? 1.0;
            mesh.ribbon(coords, top, width);
          }
          bump(`${subId}|${category}`);
        }
      }
    }

    // --- Pack ----------------------------------------------------------------
    interface Part {
      subArea: string;
      category: Category;
      indexOffset: number;
      indexCount: number;
      minY: number;
      maxY: number;
    }

    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    const parts: Part[] = [];

    for (const [key, mesh] of [...buckets].sort()) {
      if (mesh.isEmpty) continue;
      const [subArea, category] = key.split('|') as [string, Category];
      const vertexOffset = positions.length / 3;
      const indexOffset = indices.length;

      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < mesh.positions.length; i += 3) {
        const y = mesh.positions[i + 1]!;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }

      positions.push(...mesh.positions);
      normals.push(...mesh.normals);
      for (const idx of mesh.indices) indices.push(idx + vertexOffset);

      parts.push({
        subArea,
        category,
        indexOffset,
        indexCount: indices.length - indexOffset,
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
    for (let i = 0; i < positions.length; i += 3) {
      minX = Math.min(minX, positions[i]!);
      maxX = Math.max(maxX, positions[i]!);
      minY = Math.min(minY, positions[i + 1]!);
      maxY = Math.max(maxY, positions[i + 1]!);
      minZ = Math.min(minZ, positions[i + 2]!);
      maxZ = Math.max(maxZ, positions[i + 2]!);
    }

    const chunks: PendingChunk[] = [
      {name: 'positions', fmt: 'f32x3', data: Float32Array.from(positions)},
      {name: 'normals', fmt: 'f32x3', data: Float32Array.from(normals)},
      {name: 'indices', fmt: 'u32', data: Uint32Array.from(indices)},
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
    if (ambiguousStopAreas > 0) {
      log(
        `  ${ambiguousStopAreas} stop_areas had an ambiguous name and no known ` +
          'operator — left as connective tissue',
      );
    }
    for (const [k, v] of [...counts].sort()) log(`    ${k.padEnd(34)} ${v}`);
    log(
      `  ${positions.length / 3} vertices, ${indices.length / 3} triangles, ` +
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
