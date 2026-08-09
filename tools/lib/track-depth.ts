/**
 * Recover track height from OSM, where a station complex has been mapped.
 *
 * N02 is flat: it says where a line runs, never how deep. OSM's rail ways inside
 * a mapped complex do carry `level`, which is enough to make a train dive into
 * the right platform instead of gliding over the roof — the Oedo Line at Shinjuku
 * runs seven levels down, and drawing it at ground level next to an x-ray that
 * shows the platform at -38 m is the single most obviously wrong thing in the
 * view.
 *
 * Coverage is deliberately partial: only inside complexes we have fetched. Away
 * from those the height ramps back to zero, so a line is at the surface unless we
 * have a reason to believe otherwise, rather than guessed at.
 */
import {geoToEnu} from '../../src/core/geo.ts';

export interface DepthHint {
  x: number;
  z: number;
  y: number;
  /**
   * 1 for a platform, 0 for plain track. Platforms win wherever both are in
   * range, however much closer the track happens to be: a route follows the rail
   * alignment, so the nearest hint is almost always a rail way, and at Shinjuku
   * that put Oedo trains 16 m above the platform they were stopping at.
   */
  priority: number;
}

/**
 * Strip operator branding and line numbering so an OSM name can be matched to an
 * N02 one. OSM writes 都営地下鉄大江戸線 where N02 writes 12号線大江戸線; both
 * reduce to 大江戸.
 */
/**
 * OSM stop_area names carry the line in parentheses — 新宿 (都営地下鉄大江戸線).
 * Pull that out before normalising, or `lineKey` would strip the only part that
 * identifies the line and leave the station name behind.
 */
export function lineFromStopArea(name: string): string | null {
  const paren = /[（(]([^）)]+)[）)]/.exec(name);
  return paren?.[1] ?? null;
}

export function lineKey(name: string): string {
  return name
    .replace(/\(.*?\)/g, '')
    .replace(
      /(東京地下鉄|東京メトロ|都営地下鉄|都営|東日本旅客鉄道|東海旅客鉄道|JR東日本|JR|京王電鉄|小田急電鉄|東急電鉄|東武鉄道|西武鉄道|京成電鉄|京浜急行電鉄|相模鉄道|首都圏新都市鉄道|東京臨海高速鉄道)/g,
      '',
    )
    .replace(/(電鉄|鉄道|旅客)/g, '')
    .replace(/^\d+号線/, '')
    .replace(/[線]$/, '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * Do two line names refer to the same line? Substring either way, because one
 * source often qualifies what the other leaves bare.
 *
 * Loose on its own — 京王 is a substring of 京王新, and the Keio Line and the
 * Keio New Line are different lines at different depths. Callers should go
 * through `matchDepthHints`, which prefers exact matches and only falls back to
 * this when nothing exact exists.
 */
export function sameLine(a: string, b: string): boolean {
  const ka = lineKey(a);
  const kb = lineKey(b);
  if (ka.length < 2 || kb.length < 2) return false;
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

/**
 * Hints for one line, exact name matches winning outright.
 *
 * Substring matching alone put Keio Line trains on the Keio New Line's platform,
 * 11 m too deep, because 京王 is a prefix of 京王新. Requiring an exact
 * normalised match first resolves every case where both lines are actually
 * present, and the fallback still covers lines only one source names in full.
 */
export function matchDepthHints(
  hints: Map<string, DepthHint[]>,
  lineName: string,
): DepthHint[] {
  const key = lineKey(lineName);
  const exact: DepthHint[] = [];
  const loose: DepthHint[] = [];
  for (const [name, list] of hints) {
    if (lineKey(name) === key) exact.push(...list);
    else if (sameLine(name, lineName)) loose.push(...list);
  }
  return exact.length > 0 ? exact : loose;
}

interface OsmElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  members?: Array<{type: string; ref: number; role: string}>;
  tags?: Record<string, string>;
}

/** Parse a `level` value; ranges and lists take the first usable number. */
function firstLevel(value: string | undefined): number | null {
  if (value === undefined) return null;
  for (const part of value.split(';')) {
    const n = Number(part.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Depth hints per OSM line name, from one complex's data.
 *
 * @param metresPerLevelBelow Matches levels.json so track and structure agree.
 */
export function extractDepthHints(
  osm: {elements: OsmElement[]},
  metresPerLevelBelow: number,
  metresPerLevelAbove: number,
): Map<string, DepthHint[]> {
  const nodes = new Map<number, OsmElement>();
  const ways = new Map<number, OsmElement>();
  const relations: OsmElement[] = [];
  for (const el of osm.elements) {
    if (el.type === 'relation') {
      relations.push(el);
      continue;
    }
    // Overpass emits each element twice; the second copy has no tags.
    const target = el.type === 'node' ? nodes : el.type === 'way' ? ways : null;
    if (!target) continue;
    const prev = target.get(el.id);
    if (!prev || (!prev.tags && el.tags)) target.set(el.id, el);
  }

  const out = new Map<string, DepthHint[]>();
  const add = (name: string, hints: DepthHint[]) => {
    const list = out.get(name) ?? [];
    list.push(...hints);
    if (list.length > 0) out.set(name, list);
  };

  const pointsOf = (
    way: OsmElement,
    y: number,
    priority: number,
  ): DepthHint[] => {
    const hints: DepthHint[] = [];
    for (const ref of way.nodes ?? []) {
      const node = nodes.get(ref);
      if (!node || node.lat === undefined || node.lon === undefined) continue;
      const e = geoToEnu(node.lat, node.lon);
      hints.push({x: e.x, z: e.z, y, priority});
    }
    return hints;
  };

  /**
   * Platforms first, and they win where they overlap track.
   *
   * A platform's level is where a train actually stops, and it is often the more
   * carefully mapped of the two: at Shinjuku the Oedo Line's rail ways are tagged
   * level -4 while its platform is level -7, a 16 m difference that decides
   * whether a train arrives at the platform the x-ray draws or floats above it.
   */
  for (const rel of relations) {
    const tags = rel.tags ?? {};
    if (tags['public_transport'] !== 'stop_area') continue;
    const line = lineFromStopArea(tags['name'] ?? '');
    if (!line) continue;

    for (const member of rel.members ?? []) {
      if (member.type !== 'way') continue;
      const way = ways.get(member.ref);
      if (!way) continue;
      const wayTags = way.tags ?? {};
      if (
        wayTags['railway'] !== 'platform' &&
        wayTags['public_transport'] !== 'platform'
      ) {
        continue;
      }
      const level = firstLevel(wayTags['level'] ?? wayTags['layer']);
      if (level === null) continue;
      const y = level * (level < 0 ? metresPerLevelBelow : metresPerLevelAbove);
      add(line, pointsOf(way, y, 1));
    }
  }

  for (const way of ways.values()) {
    const tags = way.tags ?? {};
    if (!['rail', 'subway', 'light_rail'].includes(tags['railway'] ?? '')) {
      continue;
    }
    const name = tags['name'];
    if (!name) continue;

    const level = firstLevel(tags['level'] ?? tags['layer']);
    if (level === null) continue;

    const y = level * (level < 0 ? metresPerLevelBelow : metresPerLevelAbove);

    add(name, pointsOf(way, y, 0));
  }
  return out;
}

/**
 * Assign a height to every point of a route.
 *
 * Points near a matching hint take its height; everywhere else ramps linearly
 * back to zero over `rampM` of arc. The ramp matters as much as the depths: a
 * step change would make a train drop 38 m between two frames, and a train has to
 * be visibly descending on approach for the picture to make sense.
 */
export function assignRouteHeights(
  points: Float32Array,
  arcs: Float32Array,
  hints: DepthHint[],
  snapRadiusM: number,
  rampM: number,
): Float32Array {
  const count = arcs.length;
  const y = new Float32Array(count);
  if (hints.length === 0) return y;

  // Grid index; hint sets are small but routes have thousands of points.
  const cell = Math.max(snapRadiusM, 1);
  const grid = new Map<string, DepthHint[]>();
  for (const h of hints) {
    const key = `${Math.floor(h.x / cell)},${Math.floor(h.z / cell)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(h);
    else grid.set(key, [h]);
  }

  const known = new Float32Array(count);
  const hasKnown = new Uint8Array(count);
  const radiusSq = snapRadiusM * snapRadiusM;

  for (let i = 0; i < count; i++) {
    const px = points[i * 2]!;
    const pz = points[i * 2 + 1]!;
    const cx = Math.floor(px / cell);
    const cz = Math.floor(pz / cell);
    let best = radiusSq;
    let bestPriority = -1;
    let value = 0;
    let found = false;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const h of grid.get(`${cx + dx},${cz + dz}`) ?? []) {
          const d = (h.x - px) ** 2 + (h.z - pz) ** 2;
          if (d > radiusSq) continue;
          // Higher priority always wins; distance only breaks ties within a tier.
          if (
            h.priority > bestPriority ||
            (h.priority === bestPriority && d < best)
          ) {
            bestPriority = h.priority;
            best = d;
            value = h.y;
            found = true;
          }
        }
      }
    }
    if (found) {
      known[i] = value;
      hasKnown[i] = 1;
    }
  }

  // Nearest known height in each direction, by arc distance.
  const dist = new Float32Array(count).fill(Infinity);
  const value = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    if (hasKnown[i]) {
      dist[i] = 0;
      value[i] = known[i]!;
    } else if (i > 0 && Number.isFinite(dist[i - 1]!)) {
      dist[i] = dist[i - 1]! + (arcs[i]! - arcs[i - 1]!);
      value[i] = value[i - 1]!;
    }
  }
  for (let i = count - 2; i >= 0; i--) {
    if (hasKnown[i]) continue;
    const back = dist[i + 1]! + (arcs[i + 1]! - arcs[i]!);
    if (back < dist[i]!) {
      dist[i] = back;
      value[i] = value[i + 1]!;
    }
  }

  for (let i = 0; i < count; i++) {
    const d = dist[i]!;
    if (!Number.isFinite(d)) continue;
    y[i] = value[i]! * Math.max(0, 1 - d / rampM);
  }

  // Light smoothing so adjacent OSM ways disagreeing by a level do not produce a
  // visible stair under a moving train.
  const smoothed = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const a = y[Math.max(0, i - 1)]!;
    const b = y[i]!;
    const c = y[Math.min(count - 1, i + 1)]!;
    smoothed[i] = (a + 2 * b + c) / 4;
  }
  return smoothed;
}
