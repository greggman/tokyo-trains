/**
 * Guards on the generated Shinjuku complex.
 *
 * The vertical model is the whole point of the x-ray, and it is also the part
 * most easily broken by a plausible-looking change to level handling — so the
 * depths are asserted explicitly rather than eyeballed in a screenshot.
 */
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStn} from '../src/assets/stn.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSET = join(ROOT, 'assets', 'complex-shinjuku.stn');

interface Part {
  subArea: string;
  category: string;
  segmentOffset: number;
  segmentCount: number;
  minY: number;
  maxY: number;
}

interface ComplexManifest {
  memberStations: string[];
  kind: 'complex';
  id: string;
  bounds: [number, number, number, number, number, number];
  subAreas: Array<{id: string; operator: string}>;
  parts: Part[];
}

describe(
  'Shinjuku complex geometry',
  {skip: existsSync(ASSET) ? false : 'run `npm run build:complex`'},
  () => {
    const load = async () => {
      const buf = await readFile(ASSET);
      return parseStn<ComplexManifest>(
        buf.buffer.slice(
          buf.byteOffset,
          buf.byteOffset + buf.byteLength,
        ) as ArrayBuffer,
      );
    };

    const platformOf = (parts: Part[], subArea: string): Part => {
      const p = parts.find(
        x => x.subArea === subArea && x.category === 'platform',
      );
      assert.ok(p, `no platform geometry for ${subArea}`);
      return p;
    };

    test('stays within the complex bounding box', async () => {
      const {manifest} = await load();
      const [minX, , minZ, maxX, , maxZ] = manifest.bounds;
      // The bbox is ~1.5 km square. Overpass returns whole ways that trail far
      // outside it, so an unclipped build lands around 6 km instead.
      assert.ok(maxX - minX < 2000, `x span ${(maxX - minX).toFixed(0)} m`);
      assert.ok(maxZ - minZ < 2200, `z span ${(maxZ - minZ).toFixed(0)} m`);
    });

    test('the two Oedo stations sit at clearly different depths', async () => {
      const {manifest} = await load();
      const shinjuku = platformOf(manifest.parts, 'toei-oedo');
      const nishiguchi = platformOf(manifest.parts, 'toei-oedo-nishiguchi');

      // Same operator, same line, same complex, ~540 m apart on the surface —
      // and 16 m apart vertically. This is the case the complex model exists for.
      assert.ok(shinjuku.maxY < -35, `E-27 at ${shinjuku.maxY.toFixed(1)} m`);
      assert.ok(
        nishiguchi.maxY > -25 && nishiguchi.maxY < -18,
        `E-01 at ${nishiguchi.maxY.toFixed(1)} m`,
      );
      assert.ok(
        nishiguchi.maxY - shinjuku.maxY > 10,
        'the two Oedo platforms should be well separated vertically',
      );
    });

    test('platform depths order the operators correctly', async () => {
      const {manifest} = await load();
      const depth = (id: string) => platformOf(manifest.parts, id).maxY;

      // Shallow to deep. Getting this order wrong means the level model broke.
      const order = [
        'seibu', // elevated
        'jr', // at grade
        'odakyu', // upper deck at grade, lower below
        'metro-marunouchi',
        'keio',
        'toei-oedo-nishiguchi',
        'toei-oedo', // deepest
      ];
      for (let i = 1; i < order.length; i++) {
        assert.ok(
          depth(order[i]!) <= depth(order[i - 1]!),
          `${order[i]} (${depth(order[i]!).toFixed(1)} m) should not be above ` +
            `${order[i - 1]} (${depth(order[i - 1]!).toFixed(1)} m)`,
        );
      }
      assert.ok(depth('seibu') > 0, 'Seibu-Shinjuku is elevated');
    });

    test('every operator box got its own geometry', async () => {
      const {manifest} = await load();
      const withGeometry = new Set(manifest.parts.map(p => p.subArea));
      for (const id of [
        'jr',
        'odakyu',
        'keio',
        'metro-marunouchi',
        'toei-oedo',
        'toei-oedo-nishiguchi',
        'seibu',
        'sanchome-marunouchi',
        'sanchome-fukutoshin',
        'sanchome-shinjuku',
      ]) {
        assert.ok(withGeometry.has(id), `${id} produced no geometry at all`);
      }
    });

    test('the concourse carries the bulk of the structure', async () => {
      const {manifest} = await load();
      const drawn = (pred: (p: Part) => boolean) =>
        manifest.parts.filter(pred).reduce((n, p) => n + p.segmentCount, 0);

      const concourse = drawn(p => p.subArea === 'concourse');
      const total = drawn(() => true);
      // The connective tissue is what makes this one structure rather than ten
      // adjacent stations, and OSM maps it far more densely than the platforms.
      assert.ok(
        concourse / total > 0.5,
        `concourse is only ${((concourse / total) * 100).toFixed(0)}%`,
      );
    });

    test('every segment addresses a real pair of points', async () => {
      const file = await load();
      const points = file.f32('points');
      const segments = file.u32('segments');
      const vertexCount = points.length / 3;
      assert.ok(vertexCount > 1000);

      // The shader reads base and base + 1, so the last point can never be the
      // start of a segment.
      let max = 0;
      for (let i = 0; i < segments.length; i++) {
        if (segments[i]! > max) max = segments[i]!;
      }
      assert.ok(
        max + 1 < vertexCount,
        `segment start ${max} has no partner in ${vertexCount} vertices`,
      );

      // Parts have to tile the segment buffer exactly: the renderer draws all of
      // them in one instanced call and looks the part up per segment, so a gap
      // would silently style some segments as part zero.
      let next = 0;
      for (const part of file.manifest.parts) {
        assert.equal(
          part.segmentOffset,
          next,
          `part ${part.subArea}|${part.category} does not start where the ` +
            'previous one ended',
        );
        next += part.segmentCount;
      }
      assert.equal(next, segments.length, 'parts do not cover every segment');
    });

    test('a stairway climbs between the floors it joins', async () => {
      const file = await load();
      const points = file.f32('points');
      const segments = file.u32('segments');
      const steps = file.manifest.parts.filter(p => p.category === 'steps');
      assert.ok(steps.length > 0, 'no stairs at all');

      // Emitting a flight once per level laid the same stairway flat on each of
      // them, which is why stairs did not look like stairs. A flight now spans
      // its two floors, so some of its segments must have a vertical component.
      let inclined = 0;
      let total = 0;
      for (const part of steps) {
        for (let i = 0; i < part.segmentCount; i++) {
          const base = segments[part.segmentOffset + i]! * 3;
          const rise = Math.abs(points[base + 4]! - points[base + 1]!);
          const run = Math.hypot(
            points[base + 3]! - points[base]!,
            points[base + 5]! - points[base + 2]!,
          );
          total++;
          if (rise > 0.2 && run > 0.2) inclined++;
        }
      }
      assert.ok(
        inclined / total > 0.2,
        `only ${((inclined / total) * 100).toFixed(0)}% of step segments climb`,
      );
    });

    test('corridors and platforms have height, not just width', async () => {
      const file = await load();
      const bounds = new Map(
        file.manifest.parts.map(p => [
          `${p.subArea}|${p.category}`,
          p.maxY - p.minY,
        ]),
      );
      // A corridor drawn as a flat ribbon is a plane, not a space. Both of these
      // are extruded, so each part spans at least its own extrusion height even
      // where every member sits on one floor.
      const footway = bounds.get('concourse|footway');
      assert.ok(
        footway !== undefined && footway > 2,
        `footway span ${footway}`,
      );
      for (const [key, span] of bounds) {
        if (!key.endsWith('|platform')) continue;
        assert.ok(span >= 1, `${key} is flat (${span?.toFixed(2)} m)`);
      }
    });

    test('nothing is modelled outside the complex boundary', async () => {
      const file = await load();
      const points = file.f32('points');
      const [minX, , minZ, maxX, , maxZ] = file.manifest.bounds;

      // The bbox is the authored statement of what the complex is. Carrying a
      // node of overshoot past it — so ways reached the edge rather than
      // stopping short — pushed track and passages up to 90 m beyond, close
      // enough to Tochomae and Nishi-Shinjuku to present them as members.
      for (let i = 0; i < points.length; i += 3) {
        assert.ok(
          points[i]! >= minX - 0.5 && points[i]! <= maxX + 0.5,
          `vertex at x=${points[i]} is outside [${minX}, ${maxX}]`,
        );
        assert.ok(
          points[i + 2]! >= minZ - 0.5 && points[i + 2]! <= maxZ + 0.5,
          `vertex at z=${points[i + 2]} is outside [${minZ}, ${maxZ}]`,
        );
      }
    });

    test('membership is what the curated file says, and nothing else', async () => {
      const file = await load();
      const members = file.manifest.memberStations;

      // The premise of the whole complex model: walkable connectivity is
      // hand-authored, never inferred from proximity. Tochomae is 90 m from the
      // boundary and Nishi-Shinjuku 250 m, and neither connects underground.
      for (const name of ['新宿', '新宿西口', '西武新宿', '新宿三丁目']) {
        assert.ok(members.includes(name), `${name} should be a member`);
      }
      for (const name of ['都庁前', '西新宿']) {
        assert.ok(
          !members.includes(name),
          `${name} is not part of the complex`,
        );
      }
    });

    test('no segment is degenerate', async () => {
      const file = await load();
      const points = file.f32('points');
      const segments = file.u32('segments');
      // A zero-length segment has no direction to expand perpendicular to, so it
      // renders as a stray blob wherever the fallback direction points.
      let degenerate = 0;
      for (const base of segments) {
        const a = base * 3;
        const b = a + 3;
        const d =
          Math.abs(points[b]! - points[a]!) +
          Math.abs(points[b + 1]! - points[a + 1]!) +
          Math.abs(points[b + 2]! - points[a + 2]!);
        if (d < 1e-6) degenerate++;
      }
      assert.equal(degenerate, 0, `${degenerate} zero-length segments`);
    });
  },
);
