/**
 * What kind of thing an OSM way is, for the purposes of a station x-ray.
 *
 * Split out from build-complex.ts so the street rule can be tested. That rule is
 * the difference between modelling a station and modelling the neighbourhood
 * around it, and it fails quietly: everything it lets through renders perfectly
 * well and simply is not part of the building.
 */

/**
 * Parse a `level` value; ranges like "-1-0" and lists like "0;1" both appear.
 *
 * Duplicated from build-complex.ts rather than shared, because the classifier is
 * imported by tests that must not pull in the whole builder.
 */
function parseLevels(value: string | undefined): number[] {
  if (value === undefined) return [];
  const out: number[] = [];
  for (const part of value.split(';')) {
    const trimmed = part.trim();
    const range = /^(-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)$/.exec(trimmed);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i);
      continue;
    }
    const n = Number(trimmed);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

export type Category =
  | 'wall'
  | 'floor'
  | 'platform'
  | 'footway'
  | 'steps'
  | 'rail'
  | 'entrance';

/** `footway=*` values that describe a street rather than a building. */
export const STREET_FOOTWAYS = [
  'sidewalk',
  'crossing',
  'traffic_island',
  'access_aisle',
];

export function classify(tags: Record<string, string>): Category | null {
  if (tags['indoor'] === 'wall') return 'wall';
  if (
    tags['railway'] === 'platform' ||
    tags['public_transport'] === 'platform'
  ) {
    return 'platform';
  }
  if (tags['railway'] === 'subway_entrance' || tags['entrance'])
    return 'entrance';
  if (tags['highway'] === 'steps') {
    // Stairs into a station, not stairs in the street.
    //
    // These used to be kept unconditionally, because the flight from pavement
    // to subway entrance is usually tagged neither indoor nor tunnel and
    // dropping it would sever every entrance from its concourse. But that also
    // admitted the outdoor steps between Sakura Stage and Fukuras at Shibuya,
    // which are a piece of street.
    //
    // A bridge is outdoors by definition. Otherwise: enclosed counts, and so
    // does going below ground, which is what an entrance stair does and what
    // a flight between two plazas does not.
    if (tags['bridge'] !== undefined) return null;
    const enclosed =
      tags['indoor'] !== undefined ||
      tags['tunnel'] !== undefined ||
      tags['covered'] === 'yes';
    const descends = parseLevels(tags['level'] ?? tags['layer']).some(
      l => l < 0,
    );
    return enclosed || descends ? 'steps' : null;
  }
  if (
    tags['railway'] === 'rail' ||
    tags['railway'] === 'subway' ||
    tags['railway'] === 'light_rail'
  ) {
    return 'rail';
  }
  // Circulation before rooms, deliberately.
  //
  // A way with `highway=footway` is a path; `indoor=yes` on it says the path is
  // inside, not that it is a room. Testing `indoor` first classified the 77
  // indoor footways at Shinjuku — the largest circulation group there, and the
  // main concourses among them — as floors, so they drew as faint outlines
  // instead of the passages they are.
  if (['footway', 'corridor', 'pedestrian'].includes(tags['highway'] ?? '')) {
    // Streets are not station infrastructure.
    //
    // `level` is not evidence of anything: every surface feature in OSM defaults
    // to level 0, so accepting it let 108 sidewalks, 63 pedestrian crossings and
    // 60 unroofed paths into the model — including the painted crossing outside
    // the east exit, which is a famous piece of road and no part of the station.
    // Being indoors, in a tunnel, or under cover is evidence; being at ground
    // level is not.
    if (STREET_FOOTWAYS.includes(tags['footway'] ?? '')) return null;
    const enclosed =
      tags['indoor'] !== undefined ||
      tags['tunnel'] !== undefined ||
      tags['covered'] === 'yes';
    return enclosed ? 'footway' : null;
  }
  // An area tagged only `indoor` is a room, a hall or an open floor plate.
  if (['room', 'area', 'corridor', 'yes'].includes(tags['indoor'] ?? '')) {
    return 'floor';
  }
  return null;
}
