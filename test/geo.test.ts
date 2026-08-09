import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {
  geoToEnu,
  enuToGeo,
  ecefDistance,
  ORIGIN_LAT,
  ORIGIN_LON,
} from '../src/core/geo.ts';

/** Planar distance between two geodetic points as the projection sees them. */
function projected(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const a = geoToEnu(lat1, lon1);
  const b = geoToEnu(lat2, lon2);
  return Math.hypot(b.x - a.x, b.z - a.z);
}

describe('ENU projection', () => {
  test('the origin maps to zero', () => {
    const o = geoToEnu(ORIGIN_LAT, ORIGIN_LON);
    assert.ok(Math.abs(o.x) < 1e-9);
    assert.ok(Math.abs(o.z) < 1e-9);
  });

  test('north is -z and east is +x', () => {
    const north = geoToEnu(ORIGIN_LAT + 0.01, ORIGIN_LON);
    const east = geoToEnu(ORIGIN_LAT, ORIGIN_LON + 0.01);
    assert.ok(north.z < 0, 'moving north must decrease z');
    assert.ok(Math.abs(north.x) < 1e-9);
    assert.ok(east.x > 0, 'moving east must increase x');
    assert.ok(Math.abs(east.z) < 1e-9);
  });

  test('round-trips through the iterative inverse', () => {
    for (const [lat, lon] of [
      [35.69, 139.7],
      [35.6, 139.9],
      [36.5, 140.5],
      [34.9, 138.9],
    ] as const) {
      const e = geoToEnu(lat, lon);
      const g = enuToGeo(e.x, e.z);
      assert.ok(Math.abs(g.lat - lat) < 1e-9, `lat ${g.lat} != ${lat}`);
      assert.ok(Math.abs(g.lon - lon) < 1e-9, `lon ${g.lon} != ${lon}`);
    }
  });

  test('sub-centimetre at complex scale', () => {
    // Oedo Shinjuku E-27 to Shinjuku-nishiguchi E-01: the ~540 m pair the complex
    // model depends on keeping distinct.
    const a = {lat: 35.688462, lon: 139.699019};
    const b = {lat: 35.693367, lon: 139.699121};

    const planar = projected(a.lat, a.lon, b.lat, b.lon);
    const truth = ecefDistance(a.lat, a.lon, b.lat, b.lon);

    assert.ok(planar > 500 && planar < 600, `expected ~540 m, got ${planar}`);
    assert.ok(Math.abs(planar - truth) < 0.01, `${planar} vs ${truth}`);
  });

  test('sub-metre across the multi-complex working area', () => {
    // Shinjuku out to Ikebukuro / Ueno / Shibuya is all inside ~10 km.
    for (const [lat, lon] of [
      [35.7295, 139.7109], // Ikebukuro
      [35.7141, 139.7774], // Ueno
      [35.658, 139.7016], // Shibuya
    ] as const) {
      const planar = projected(ORIGIN_LAT, ORIGIN_LON, lat, lon);
      const truth = ecefDistance(ORIGIN_LAT, ORIGIN_LON, lat, lon);
      assert.ok(
        Math.abs(planar - truth) < 1,
        `${planar} vs ${truth} at ${lat},${lon}`,
      );
    }
  });

  test('stays sub-pixel to the edge of the network view', () => {
    // ~110 km out, past the far corner of the Kanto view. At the zoom where this
    // is on screen one pixel is ~100 m, so tens of metres is genuinely invisible.
    // A scale fixed at the origin latitude instead of the midpoint would be off
    // by ~270 m here, which is why the midpoint version exists.
    const lat = ORIGIN_LAT + 0.7;
    const lon = ORIGIN_LON + 0.9;
    const planar = projected(ORIGIN_LAT, ORIGIN_LON, lat, lon);
    const truth = ecefDistance(ORIGIN_LAT, ORIGIN_LON, lat, lon);

    assert.ok(Math.abs(planar - truth) < 30, `${planar} vs ${truth}`);
    assert.ok(
      Math.abs(planar - truth) / truth < 3e-4,
      'relative error too large',
    );
  });
});
