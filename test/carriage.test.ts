/**
 * Carriage placement on curved track.
 *
 * A carriage is rigid, so its body spans the chord between its own two ends. The
 * failure this guards is subtle by design: orienting to the midpoint tangent
 * still looks plausible in a screenshot — every car sits neatly on the line —
 * it just makes a curve read as a smooth ribbon rather than a chain of straight
 * boxes, because no car is ever at an angle to its neighbour.
 */
import {test, suite} from 'node:test';
import assert from 'node:assert/strict';
import {carriagePose, type CarriagePose} from '../src/transit/carriage.ts';

/** A quarter circle of radius 200 m, as a polyline sampled every degree. */
class ArcTrack {
  readonly radius = 200;

  sampleAt(
    _railway: number,
    arc: number,
    out: {x: number; y: number; z: number},
  ) {
    const theta = arc / this.radius;
    out.x = this.radius * Math.sin(theta);
    out.y = 0;
    out.z = this.radius * (1 - Math.cos(theta));
  }
}

/** Straight track running east, with a constant 1-in-50 climb. */
const straight = {
  sampleAt(
    _railway: number,
    arc: number,
    out: {x: number; y: number; z: number},
  ) {
    out.x = arc;
    out.y = arc / 50;
    out.z = 0;
  },
};

const pose = (): CarriagePose => ({x: 0, y: 0, z: 0, dx: 0, dz: 0, slope: 0});

suite('carriage placement', () => {
  test('the body spans its own two ends', () => {
    const track = new ArcTrack();
    const out = pose();
    const half = 10;
    carriagePose(track, 0, 100, half, 1, out);

    const back = {x: 0, y: 0, z: 0};
    const front = {x: 0, y: 0, z: 0};
    track.sampleAt(0, 100 - half, back);
    track.sampleAt(0, 100 + half, front);

    // Centre is the midpoint of the ends, not the arc midpoint.
    assert.ok(Math.abs(out.x - (back.x + front.x) / 2) < 1e-9);
    assert.ok(Math.abs(out.z - (back.z + front.z) / 2) < 1e-9);

    // And the heading is that chord, so the modelled ends land on the track —
    // to within the chord's own shortening. Sampling ±half of *arc* gives a
    // chord slightly shorter than the body it stands for, so a 20 m carriage on
    // a 200 m radius overhangs its sample points by about 8 mm. Solving for the
    // arc offset whose chord is exactly the body length would remove that; at
    // millimetres on a train it is not worth the iteration.
    const endX = out.x + out.dx * half;
    const endZ = out.z + out.dz * half;
    assert.ok(
      Math.hypot(endX - front.x, endZ - front.z) < 0.02,
      'the leading end is not close to where the track is',
    );
  });

  test('the body cuts the corner rather than following the tangent', () => {
    // A polyline corner, not a smooth arc, and deliberately so. On constant
    // curvature the chord between two points symmetric about the midpoint is
    // exactly parallel to the tangent there, so a circle cannot tell the two
    // methods apart. Real track is a polyline: all of its curvature is
    // concentrated at vertices, which is precisely where they differ.
    const corner = 500;
    const turn = Math.PI / 6; // 30 degrees
    const polyline = {
      sampleAt(
        _railway: number,
        arc: number,
        out: {x: number; y: number; z: number},
      ) {
        out.y = 0;
        if (arc <= corner) {
          out.x = arc;
          out.z = 0;
        } else {
          out.x = corner + (arc - corner) * Math.cos(turn);
          out.z = (arc - corner) * Math.sin(turn);
        }
      },
    };

    const out = pose();
    carriagePose(polyline, 0, corner, 10, 1, out);

    // Straddling the vertex, the body bisects the turn: half the angle, not
    // either leg. The midpoint tangent would have given one leg or the other.
    const heading = Math.atan2(out.dz, out.dx);
    assert.ok(
      Math.abs(heading - turn / 2) < 1e-9,
      `heading ${heading.toFixed(4)} is not the bisector ${(turn / 2).toFixed(4)}`,
    );

    // And it cuts inside the corner rather than touching the vertex.
    assert.ok(
      out.z > 0 && out.x < corner,
      `body centre (${out.x.toFixed(2)}, ${out.z.toFixed(2)}) is not inside the turn`,
    );
  });

  test('heading flips with direction, and only that', () => {
    const track = new ArcTrack();
    const up = pose();
    const down = pose();
    carriagePose(track, 0, 100, 10, 1, up);
    carriagePose(track, 0, 100, 10, -1, down);

    // Same body, opposite heading. This is what keeps the lateral offset from
    // cancelling where the route folds back on itself.
    assert.ok(Math.abs(up.x - down.x) < 1e-9);
    assert.ok(Math.abs(up.z - down.z) < 1e-9);
    assert.ok(Math.abs(up.dx + down.dx) < 1e-9);
    assert.ok(Math.abs(up.dz + down.dz) < 1e-9);
  });

  test('height is the mean of the two ends', () => {
    const out = pose();
    carriagePose(straight, 0, 500, 10, 1, out);
    // 490/50 and 510/50 average to 10 — the body does not sit at one end's level.
    assert.ok(Math.abs(out.y - 10) < 1e-9, `y was ${out.y}`);
  });

  test('gradient is reported, and flips with direction', () => {
    // Without this the shader has no way to pitch the body, and a carriage on
    // the Ōedo Line's 38.5 m descent into Shinjuku stays level while the track
    // under it dives.
    const up = pose();
    const down = pose();
    carriagePose(straight, 0, 500, 10, 1, up);
    carriagePose(straight, 0, 500, 10, -1, down);

    // The track climbs 1 in 50 along increasing arc.
    assert.ok(Math.abs(up.slope - 0.02) < 1e-9, `slope was ${up.slope}`);
    // A train running the other way down the same track is descending.
    assert.ok(Math.abs(down.slope + 0.02) < 1e-9, `slope was ${down.slope}`);
  });

  test('level track reports no gradient', () => {
    const out = pose();
    carriagePose(new ArcTrack(), 0, 100, 10, 1, out);
    assert.equal(out.slope, 0);
  });

  test('a degenerate sample does not produce a NaN heading', () => {
    // Past the end of a route both samples can clamp to the same point.
    const stuck = {
      sampleAt(_r: number, _a: number, o: {x: number; y: number; z: number}) {
        o.x = 5;
        o.y = 0;
        o.z = 5;
      },
    };
    const out = pose();
    carriagePose(stuck, 0, 100, 10, 1, out);
    assert.ok(Number.isFinite(out.dx) && Number.isFinite(out.dz));
    assert.ok(Math.abs(Math.hypot(out.dx, out.dz) - 1) < 1e-9);
  });
});
