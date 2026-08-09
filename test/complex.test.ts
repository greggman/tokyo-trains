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
  indexOffset: number;
  indexCount: number;
  minY: number;
  maxY: number;
}

interface ComplexManifest {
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
      const triangles = (pred: (p: Part) => boolean) =>
        manifest.parts.filter(pred).reduce((n, p) => n + p.indexCount / 3, 0);

      const concourse = triangles(p => p.subArea === 'concourse');
      const total = triangles(() => true);
      // The connective tissue is what makes this one structure rather than ten
      // adjacent stations, and OSM maps it far more densely than the platforms.
      assert.ok(
        concourse / total > 0.5,
        `concourse is only ${((concourse / total) * 100).toFixed(0)}%`,
      );
    });

    test('indices stay inside the vertex buffer', async () => {
      const file = await load();
      const positions = file.f32('positions');
      const indices = file.u32('indices');
      const vertexCount = positions.length / 3;
      assert.ok(vertexCount > 1000);
      let max = 0;
      for (let i = 0; i < indices.length; i++) {
        if (indices[i]! > max) max = indices[i]!;
      }
      assert.ok(
        max < vertexCount,
        `index ${max} exceeds ${vertexCount} vertices`,
      );

      for (const part of file.manifest.parts) {
        assert.ok(
          part.indexOffset + part.indexCount <= indices.length,
          `part ${part.subArea}|${part.category} runs past the index buffer`,
        );
      }
    });
  },
);
