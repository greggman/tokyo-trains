/**
 * What counts as part of a station.
 *
 * This rule fails quietly in the worst way: everything it wrongly lets through
 * renders perfectly well and simply is not the building. Shinjuku's model was
 * carrying 108 sidewalks, 63 pedestrian crossings and 60 unroofed paths —
 * including the painted crossing outside the east exit, which is famous, and is
 * a piece of road.
 */
import {test, suite} from 'node:test';
import assert from 'node:assert/strict';
import {classify} from '../tools/lib/complex-classify.ts';

suite('what belongs to a station complex', () => {
  test('street footways are excluded whatever level they claim', () => {
    // `level` is not evidence: every surface feature in OSM defaults to level 0,
    // and accepting it was what let the streets in.
    for (const footway of ['sidewalk', 'crossing', 'traffic_island']) {
      assert.equal(
        classify({highway: 'footway', footway, level: '0'}),
        null,
        `${footway} should not be part of the station`,
      );
      assert.equal(
        classify({highway: 'footway', footway, indoor: 'yes'}),
        null,
        `${footway} should not be part of the station even tagged indoor`,
      );
    }
  });

  test('an unroofed path at ground level is a street', () => {
    assert.equal(classify({highway: 'footway', level: '0'}), null);
    assert.equal(classify({highway: 'pedestrian', level: '0'}), null);
    // Including one that claims to be on an upper level: without indoor, tunnel
    // or covered there is nothing to say it is inside anything.
    assert.equal(classify({highway: 'footway', level: '1'}), null);
  });

  test('enclosure is what makes a path station circulation', () => {
    assert.equal(classify({highway: 'footway', indoor: 'yes'}), 'footway');
    assert.equal(classify({highway: 'corridor', indoor: 'footway'}), 'footway');
    assert.equal(classify({highway: 'footway', tunnel: 'yes'}), 'footway');
    assert.equal(
      classify({highway: 'footway', tunnel: 'building_passage'}),
      'footway',
    );
    assert.equal(classify({highway: 'pedestrian', covered: 'yes'}), 'footway');
  });

  test('the rest of the categories still classify', () => {
    assert.equal(classify({indoor: 'wall'}), 'wall');
    assert.equal(classify({railway: 'platform'}), 'platform');
    assert.equal(classify({public_transport: 'platform'}), 'platform');
    assert.equal(classify({railway: 'subway_entrance'}), 'entrance');
    assert.equal(classify({highway: 'steps'}), 'steps');
    assert.equal(classify({railway: 'subway'}), 'rail');
    assert.equal(classify({indoor: 'room'}), 'floor');
    assert.equal(classify({}), null);
  });

  test('steps are kept even at street level', () => {
    // The stairs down from the pavement into a subway entrance are usually
    // tagged neither indoor nor tunnel, and dropping them would sever every
    // entrance from the concourse it leads to.
    assert.equal(classify({highway: 'steps', level: '0'}), 'steps');
  });
});
