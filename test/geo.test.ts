import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {
  geoToEnu,
  enuToGeo,
  ecefDistance,
  ORIGIN_LAT,
  ORIGIN_LON,
} from '../src/core/geo.ts';
import {OrbitCamera} from '../src/scene/camera.ts';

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

describe('camera picking', () => {
  test('the screen centre ray lands on the orbit target', () => {
    const camera = new OrbitCamera({
      targetX: 120,
      targetY: -8,
      targetZ: -340,
      distance: 900,
      yaw: 0.7,
      pitch: 0.4,
    });
    const hit = camera.groundPointAt(0, 0, 16 / 9, camera.desired.targetY);
    assert.ok(hit, 'centre ray should hit the target plane');
    assert.ok(Math.abs(hit[0] - 120) < 0.01, `x ${hit[0]}`);
    assert.ok(Math.abs(hit[2] + 340) < 0.01, `z ${hit[2]}`);
  });

  test('off-centre rays move the hit in the expected screen direction', () => {
    // Yaw 0 looks north (-z), so screen right is +x and screen up is -z.
    const camera = new OrbitCamera({
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 1000,
      yaw: 0,
      pitch: 0.5,
    });
    const right = camera.groundPointAt(0.5, 0, 1, 0);
    const up = camera.groundPointAt(0, 0.5, 1, 0);
    assert.ok(right && up);
    assert.ok(right[0] > 1, `right ray should move +x, got ${right[0]}`);
    assert.ok(up[2] < -1, `up ray should move -z, got ${up[2]}`);
  });

  test('rays above the horizon miss the plane instead of returning nonsense', () => {
    const camera = new OrbitCamera({
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      distance: 1000,
      yaw: 0,
      pitch: 0.1,
    });
    assert.equal(camera.groundPointAt(0, 1, 1, 0), null);
  });
});

describe('map-style dragging', () => {
  /**
   * The drag correction relies on one property: translating the orbit target
   * translates the ground hit under a fixed screen position by exactly the same
   * vector. That is what makes a single correction land, at any zoom or pitch.
   */
  const grabAndDrag = (
    pitch: number,
    distance: number,
    from: [number, number],
    to: [number, number],
  ) => {
    const camera = new OrbitCamera({
      targetX: 250,
      targetY: 0,
      targetZ: -100,
      distance,
      yaw: 0.9,
      pitch,
    });
    const aspect = 16 / 9;
    const grab = camera.groundPointAt(from[0], from[1], aspect, 0);
    assert.ok(grab, 'grab ray must hit the ground');

    // One correction, exactly as Controls.dragTo does it.
    const hit = camera.groundPointAt(to[0], to[1], aspect, 0);
    assert.ok(hit, 'drag ray must hit the ground');
    camera.desired.targetX += grab[0] - hit[0];
    camera.desired.targetZ += grab[2] - hit[2];

    // Where does the grabbed point sit now, under the destination cursor?
    const after = camera.groundPointAt(to[0], to[1], aspect, 0);
    assert.ok(after);
    return Math.hypot(after[0] - grab[0], after[2] - grab[2]);
  };

  test('the grabbed point lands under the cursor in one correction', () => {
    // Sub-millimetre across a wide range of pitch and zoom — this is exact, not
    // an approximation that happens to be close.
    for (const pitch of [0.15, 0.4, 0.8, 1.3]) {
      for (const distance of [500, 5000, 60000]) {
        const error = grabAndDrag(pitch, distance, [-0.6, 0.3], [0.5, -0.4]);
        assert.ok(
          error < 1e-3,
          `pitch ${pitch} distance ${distance}: off by ${error} m`,
        );
      }
    }
  });

  test('a shallow pitch does not amplify the drag', () => {
    // The old pixels-times-distance heuristic drifted worst when pitched over,
    // where the ground slid several times faster than the cursor.
    const shallow = grabAndDrag(0.12, 20000, [-0.5, -0.2], [0.4, 0.25]);
    assert.ok(shallow < 1e-3, `shallow pitch off by ${shallow} m`);
  });
});
