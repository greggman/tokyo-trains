/**
 * Geodetic (WGS84 lat/lon) to a local ENU tangent plane in metres, and the render
 * frame built on it.
 *
 * World origin is Shinjuku Station. Render space is Y-up right-handed:
 *
 *     x = East, y = Up, z = South   (so z = -North)
 *
 * The whole project works in these metres — station interiors and the Kanto-wide
 * network view alike — so there is exactly one coordinate system to reason about.
 * At the ~150 km edge of the network view the tangent-plane approximation is off
 * by well under a pixel at that zoom; at complex scale it is sub-millimetre.
 */

/** WGS84 ellipsoid. */
const A = 6378137.0;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);

export const ORIGIN_LAT = 35.6896;
export const ORIGIN_LON = 139.7006;

const DEG = Math.PI / 180;

/**
 * Metres per degree at a given latitude, from the ellipsoid's radii of curvature.
 */
function scaleAt(latDeg: number): {north: number; east: number} {
  const lat = latDeg * DEG;
  const sin = Math.sin(lat);
  const w = Math.sqrt(1 - E2 * sin * sin);
  // Meridional radius (north-south) and prime-vertical radius (east-west).
  const m = (A * (1 - E2)) / (w * w * w);
  const n = A / w;
  return {north: m * DEG, east: n * Math.cos(lat) * DEG};
}

/**
 * Scale is evaluated at the midpoint latitude between the origin and the target
 * rather than fixed at the origin. Fixing it at the origin costs ~150 m of error
 * at the 110 km edge of the Kanto view — a couple of pixels at that zoom, and
 * enough to matter if it ever gets compared against another projection. The
 * midpoint is a one-line change that drops the error by two orders of magnitude.
 */
const ORIGIN_SCALE = scaleAt(ORIGIN_LAT);

export interface Enu {
  /** East, metres. */
  x: number;
  /** Up, metres. */
  y: number;
  /** South, metres — i.e. negative north. */
  z: number;
}

/** Project geodetic coordinates into render-space metres. */
export function geoToEnu(latDeg: number, lonDeg: number, heightM = 0): Enu {
  const s = scaleAt((ORIGIN_LAT + latDeg) / 2);
  return {
    x: (lonDeg - ORIGIN_LON) * s.east,
    y: heightM,
    z: -(latDeg - ORIGIN_LAT) * s.north,
  };
}

/**
 * Inverse of {@link geoToEnu}. The midpoint-latitude scale makes this implicit in
 * latitude, so it is solved by fixed-point iteration — which converges in two
 * rounds because the scale varies so slowly with latitude.
 */
export function enuToGeo(x: number, z: number): {lat: number; lon: number} {
  let lat = ORIGIN_LAT - z / ORIGIN_SCALE.north;
  let s = ORIGIN_SCALE;
  for (let i = 0; i < 3; i++) {
    s = scaleAt((ORIGIN_LAT + lat) / 2);
    lat = ORIGIN_LAT - z / s.north;
  }
  return {lat, lon: ORIGIN_LON + x / s.east};
}

/** Geocentric (ECEF) metres — exact on the WGS84 ellipsoid, no spherical fudge. */
export function geoToEcef(
  latDeg: number,
  lonDeg: number,
  heightM = 0,
): [number, number, number] {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const sin = Math.sin(lat);
  const n = A / Math.sqrt(1 - E2 * sin * sin);
  const xy = (n + heightM) * Math.cos(lat);
  return [
    xy * Math.cos(lon),
    xy * Math.sin(lon),
    (n * (1 - E2) + heightM) * sin,
  ];
}

/**
 * Straight-line distance through the ellipsoid, in metres.
 *
 * This is the reference the projection is validated against. A haversine would be
 * easier but cannot resolve sub-metre differences here: any single-radius sphere
 * misrepresents the ellipsoid's north-south and east-west scales, which differ by
 * ~0.2% at Tokyo's latitude — larger than the projection error we care about.
 *
 * Chord rather than arc: over the Kanto view the two differ by ~(d/R)²/24, about
 * 4e-5 relative at 110 km, and the tangent-plane distance this validates is itself
 * chord-like.
 */
export function ecefDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const a = geoToEcef(lat1, lon1);
  const b = geoToEcef(lat2, lon2);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
