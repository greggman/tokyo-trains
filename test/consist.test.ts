/**
 * Formation data is estimated, so these tests guard the things that must hold
 * regardless of whether a particular car count is right: the geometry of a chain
 * of carriages, and the fact that every railway resolves to something plausible.
 */
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStn} from '../src/assets/stn.ts';
import {
  consistFor,
  carOffsetM,
  trainLengthM,
  CAR_GAP_M,
} from '../src/transit/consist.ts';
import type {TimetableManifest} from '../src/transit/trains.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSET = join(ROOT, 'assets', 'timetables.stn');

describe('train formations', () => {
  test('known lines get their published car counts', () => {
    assert.equal(consistFor('odpt.Railway:Toei.Oedo', '大江戸線').cars, 8);
    assert.equal(consistFor('odpt.Railway:Toei.Mita', '三田線').cars, 6);
    assert.equal(
      consistFor('n02:東京地下鉄 4号線丸ノ内線', '4号線丸ノ内線').cars,
      6,
    );
    // A tram is a single car, and drawing it as an eight-car chain would be a
    // very visible lie on the Arakawa Line.
    assert.equal(consistFor('odpt.Railway:Toei.Arakawa', '荒川線').cars, 1);
  });

  test('the Oedo Line gets its smaller linear-motor body', () => {
    const oedo = consistFor('odpt.Railway:Toei.Oedo', '大江戸線');
    const mita = consistFor('odpt.Railway:Toei.Mita', '三田線');
    assert.ok(
      oedo.carLengthM < mita.carLengthM,
      'Oedo stock is shorter than standard commuter stock',
    );
    assert.ok(oedo.widthM < mita.widthM, 'and narrower');
  });

  test('anything unrecognised falls back to plausible commuter stock', () => {
    const unknown = consistFor('n02:架空鉄道 架空線', '架空線');
    assert.ok(unknown.cars >= 4 && unknown.cars <= 12, `${unknown.cars} cars`);
    assert.ok(unknown.carLengthM > 10 && unknown.carLengthM < 30);
    assert.ok(unknown.widthM > 2 && unknown.widthM < 4);
  });

  test('carriage offsets march down the train without overlapping', () => {
    const consist = consistFor('odpt.Railway:Toei.Shinjuku', '新宿線');
    let previous = Infinity;
    for (let i = 0; i < consist.cars; i++) {
      const offset = carOffsetM(consist, i);
      // Index 0 leads, so offsets decrease towards the rear.
      assert.ok(offset < previous, `car ${i} must sit behind car ${i - 1}`);
      if (i > 0) {
        // Consecutive centres are exactly one body plus one coupling apart, so
        // bodies abut without intersecting.
        const gap = previous - offset - consist.carLengthM;
        assert.ok(
          Math.abs(gap - CAR_GAP_M) < 1e-9,
          `gap between cars ${i - 1} and ${i} is ${gap}`,
        );
      }
      previous = offset;
    }
  });

  test('the formation is centred on the reported position', () => {
    for (const id of [
      'Toei.Shinjuku',
      'Toei.Mita',
      'Toei.Oedo',
      'Toei.Arakawa',
    ]) {
      const consist = consistFor(id, '');
      const offsets = [...Array(consist.cars).keys()].map(i =>
        carOffsetM(consist, i),
      );

      // Symmetric about zero: a five-car train sits at -2, -1, 0, +1, +2 pitches.
      const sum = offsets.reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(sum) < 1e-9, `${id} is lopsided by ${sum}`);
      for (let i = 0; i < offsets.length; i++) {
        const mirrored = offsets[offsets.length - 1 - i]!;
        assert.ok(
          Math.abs(offsets[i]! + mirrored) < 1e-9,
          `${id} car ${i} has no mirror`,
        );
      }

      // An odd formation puts one car exactly on the mark; an even one straddles.
      if (consist.cars % 2 === 1) {
        assert.ok(offsets.includes(0), `${id} should have a centre car`);
      }
    }
  });

  test('two trains stopped at one platform line up body for body', () => {
    // This is what centring buys. Anchored at the nose instead, an up-train and
    // a down-train reporting the same position would sit a whole train length
    // apart along the track rather than alongside each other.
    const consist = consistFor('odpt.Railway:Toei.Mita', '三田線');
    const at = (dir: number, i: number) => dir * carOffsetM(consist, i);

    const up = [...Array(consist.cars).keys()]
      .map(i => at(1, i))
      .sort((a, b) => a - b);
    const down = [...Array(consist.cars).keys()]
      .map(i => at(-1, i))
      .sort((a, b) => a - b);

    for (let i = 0; i < up.length; i++) {
      assert.ok(
        Math.abs(up[i]! - down[i]!) < 1e-9,
        `car ${i} sits at ${up[i]} one way and ${down[i]} the other`,
      );
    }
  });

  test('total length matches the sum of its parts', () => {
    for (const id of ['Toei.Oedo', 'Toei.Mita', 'Toei.Arakawa']) {
      const consist = consistFor(id, '');
      const expected =
        consist.cars * consist.carLengthM + (consist.cars - 1) * CAR_GAP_M;
      assert.equal(trainLengthM(consist), expected);
      // Nose and tail sit exactly half a train either side of the reported mark.
      const nose = carOffsetM(consist, 0) + consist.carLengthM / 2;
      const tail =
        carOffsetM(consist, consist.cars - 1) - consist.carLengthM / 2;
      assert.ok(
        Math.abs(nose - expected / 2) < 1e-9,
        `nose at ${nose}, expected ${expected / 2}`,
      );
      assert.ok(Math.abs(tail + expected / 2) < 1e-9, `tail at ${tail}`);
    }
  });
});

describe('left-hand running offset', () => {
  /**
   * Render space is x = East, y = Up, z = South, so "left of travel" is
   * `up x forward` = (dz, -dx) for a heading of (dx, dz). Japanese railways run
   * on the left, and without the offset an up-train and a down-train share one
   * centreline and slide straight through each other.
   */
  const leftOf = (dx: number, dz: number) => ({x: dz, z: -dx});

  test('left is where left should be for each cardinal heading', () => {
    // North is -z in render space.
    const north = leftOf(0, -1);
    assert.ok(north.x < -0.99 && Math.abs(north.z) < 1e-9, 'north -> west');

    const east = leftOf(1, 0);
    assert.ok(east.z < -0.99 && Math.abs(east.x) < 1e-9, 'east -> north');

    const south = leftOf(0, 1);
    assert.ok(south.x > 0.99, 'south -> east');

    const west = leftOf(-1, 0);
    assert.ok(west.z > 0.99, 'west -> south');
  });

  test('the offset is perpendicular to travel, never along it', () => {
    for (const angle of [0, 0.6, 1.9, 3.4, 5.2]) {
      const dx = Math.cos(angle);
      const dz = Math.sin(angle);
      const left = leftOf(dx, dz);
      assert.ok(
        Math.abs(left.x * dx + left.z * dz) < 1e-12,
        `offset leaks along the track at ${angle}`,
      );
      assert.ok(Math.abs(Math.hypot(left.x, left.z) - 1) < 1e-12);
    }
  });

  test('the offset survives a route that folds back on itself', () => {
    // About 0.08% of route vertices reverse direction, where shortest-path
    // stitching ran out along a stub and back. Sampling the heading *ahead of
    // travel* degenerates there: both directions get the same vector, the offset
    // cancels, and opposing trains sit on top of each other. Deriving one
    // direction-independent tangent and flipping it by `direction` cannot fail
    // that way, which is why the renderer does it in that order.
    const tangent = {x: 0.6, z: -0.8}; // along increasing arc

    const facing = (dir: number) => ({x: tangent.x * dir, z: tangent.z * dir});
    const up = facing(1);
    const down = facing(-1);

    const leftUp = leftOf(up.x, up.z);
    const leftDown = leftOf(down.x, down.z);

    // Opposite regardless of what the local geometry does.
    assert.ok(Math.abs(leftUp.x + leftDown.x) < 1e-12);
    assert.ok(Math.abs(leftUp.z + leftDown.z) < 1e-12);
    assert.ok(leftUp.x !== 0 || leftUp.z !== 0);
  });

  test('opposing trains end up on opposite sides, clear of each other', () => {
    const consist = consistFor('odpt.Railway:Toei.Mita', '三田線');
    const lateral = consist.widthM * 1.05;

    // Same track, one heading north and one heading south.
    const up = leftOf(0, -1);
    const down = leftOf(0, 1);

    const upX = up.x * lateral;
    const downX = down.x * lateral;
    assert.ok(upX * downX < 0, 'they must land on opposite sides');

    const separation = Math.abs(upX - downX);
    assert.ok(
      separation > consist.widthM,
      `centres ${separation.toFixed(2)} m apart cannot clear ` +
        `${consist.widthM} m bodies`,
    );
  });
});

describe(
  'station areas',
  {skip: existsSync(ASSET) ? false : 'run `npm run build:timetable`'},
  () => {
    const load = async () => {
      const buf = await readFile(ASSET);
      return parseStn<TimetableManifest & {areaNames: string[]}>(
        buf.buffer.slice(
          buf.byteOffset,
          buf.byteOffset + buf.byteLength,
        ) as ArrayBuffer,
      );
    };

    test('clusters platforms without collapsing the network', async () => {
      const file = await load();
      const lines = file.u8('areaLines');
      const xz = file.f32('areaXZ');

      assert.equal(lines.length, file.manifest.areaNames.length);
      assert.equal(xz.length, lines.length * 2);
      // Clustering that merged too eagerly would leave a handful of blobs;
      // clustering that never merged would leave one area per platform.
      assert.ok(lines.length > 1000, `only ${lines.length} areas`);
      assert.ok(lines.length < 2300, `${lines.length} areas — nothing merged`);
    });

    test("Tokyo's real interchanges come out on top", async () => {
      const file = await load();
      const lines = file.u8('areaLines');
      const names = file.manifest.areaNames;

      const ranked = [...names.keys()]
        .sort((a, b) => lines[b]! - lines[a]!)
        .slice(0, 20)
        .map(i => names[i]!);

      // If the clustering radius or the arc sampling breaks, the biggest hubs
      // stop being the biggest — a much better signal than any absolute count.
      for (const hub of ['新宿', '池袋', '渋谷', '東京']) {
        assert.ok(
          ranked.includes(hub),
          `${hub} missing from the top interchanges`,
        );
      }
      assert.ok(lines[0] !== undefined);
    });

    test('every area sits somewhere inside the Kanto view', async () => {
      const file = await load();
      const xz = file.f32('areaXZ');
      for (let i = 0; i < xz.length; i += 2) {
        assert.ok(
          Math.abs(xz[i]!) < 150_000 && Math.abs(xz[i + 1]!) < 150_000,
          `area ${i / 2} at ${xz[i]}, ${xz[i + 1]} is outside the region`,
        );
      }
    });
  },
);
