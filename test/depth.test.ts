/**
 * Track height is the difference between a train arriving at the platform the
 * x-ray draws and gliding over the roof of the station, so it is asserted
 * against the complex geometry rather than eyeballed.
 */
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStn} from '../src/assets/stn.ts';
import {Network, type TimetableManifest} from '../src/transit/trains.ts';
import {lineKey, matchDepthHints} from '../tools/lib/track-depth.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TIMETABLES = join(ROOT, 'assets', 'timetables.stn');
const COMPLEX = join(ROOT, 'assets', 'complex-shinjuku.stn');
const SHIBUYA = join(ROOT, 'assets', 'complex-shibuya.stn');
const ready =
  existsSync(TIMETABLES) && existsSync(COMPLEX) && existsSync(SHIBUYA);

describe('line-name normalisation', () => {
  test('the same line survives either source spelling', () => {
    assert.equal(lineKey('都営地下鉄大江戸線'), lineKey('12号線大江戸線'));
    assert.equal(lineKey('東京メトロ丸ノ内線'), lineKey('4号線丸ノ内線'));
    assert.equal(lineKey('京王電鉄京王線'), lineKey('京王線'));
  });

  test('the Keio Line and the Keio New Line stay apart', () => {
    // 京王 is a prefix of 京王新, and they sit 11 m apart at Shinjuku. Matching
    // on substring alone put Keio trains on the New Line's platform.
    assert.notEqual(lineKey('京王線'), lineKey('京王新線'));

    const hints = new Map([
      ['京王電鉄京王線', [{x: 0, z: 0, y: -16.5, priority: 1}]],
      ['京王新線', [{x: 0, z: 0, y: -27.5, priority: 1}]],
    ]);
    assert.deepEqual(
      matchDepthHints(hints, '京王線').map(h => h.y),
      [-16.5],
      'an exact match must win over a prefix one',
    );
    assert.deepEqual(
      matchDepthHints(hints, '京王新線').map(h => h.y),
      [-27.5],
    );
  });

  test('an unknown line simply gets no hints', () => {
    const hints = new Map([
      ['京王新線', [{x: 0, z: 0, y: -27.5, priority: 1}]],
    ]);
    assert.deepEqual(matchDepthHints(hints, '架空線'), []);
  });
});

describe(
  'trains meet their platforms',
  {skip: ready ? false : 'run `npm run assets`'},
  () => {
    const load = async (path: string) => {
      const buf = await readFile(path);
      return buf.buffer.slice(
        buf.byteOffset,
        buf.byteOffset + buf.byteLength,
      ) as ArrayBuffer;
    };

    test('depth at Shinjuku matches the x-ray, operator by operator', async () => {
      const network = new Network(
        parseStn<TimetableManifest>(await load(TIMETABLES)),
      );
      const complex = parseStn<{
        parts: Array<{
          subArea: string;
          category: string;
          segmentOffset: number;
          segmentCount: number;
        }>;
      }>(await load(COMPLEX));

      // The distinct heights a sub-area's platform outlines are drawn at, rather
      // than the part's bounds. A sub-area can legitimately span levels — Odakyu
      // Shinjuku has a surface platform and one 5.5 m down — so min or max would
      // fail a train standing correctly at the other one.
      const points = complex.f32('points');
      const segments = complex.u32('segments');
      const platform = new Map<string, number[]>();
      for (const part of complex.manifest.parts) {
        if (part.category !== 'platform') continue;
        const levels = platform.get(part.subArea) ?? [];
        for (let i = 0; i < part.segmentCount; i++) {
          const y = points[segments[part.segmentOffset + i]! * 3 + 1]!;
          if (!levels.some(v => Math.abs(v - y) < 0.5)) levels.push(y);
        }
        platform.set(part.subArea, levels);
      }

      const cases: Array<[string, string, string, number]> = [
        // line label, station, complex sub-area, tolerance in metres
        ['大江戸線', '新宿', 'toei-oedo', 1],
        ['大江戸線', '新宿西口', 'toei-oedo-nishiguchi', 2],
        ['4号線丸ノ内線', '新宿', 'metro-marunouchi', 1],
        ['京王線', '新宿', 'keio', 3],
        ['山手線', '新宿', 'jr', 1],
        ['小田原線', '新宿', 'odakyu', 2],
      ];

      const out = {x: 0, y: 0, z: 0};
      for (const [label, station, subArea, tolerance] of cases) {
        const index = network.manifest.railways.findIndex(
          r => r.label === label,
        );
        assert.ok(index >= 0, `${label} is missing`);
        const stop = network.manifest.railways[index]!.stations.find(
          s => s.title === station,
        );
        assert.ok(stop, `${label} does not call at ${station}`);

        network.sampleAt(index, stop.arc, out);
        const levels = platform.get(subArea);
        assert.ok(levels !== undefined, `no platform for ${subArea}`);
        assert.ok(
          levels.some(y => Math.abs(out.y - y) <= tolerance),
          `${label} at ${station}: train ${out.y.toFixed(1)} m vs platforms ` +
            `[${levels.map(y => y.toFixed(1)).join(', ')}]`,
        );
      }
    });

    test('the deepest line really is the Oedo Line', async () => {
      const network = new Network(
        parseStn<TimetableManifest>(await load(TIMETABLES)),
      );
      const out = {x: 0, y: 0, z: 0};
      let deepest = 0;
      let deepestLabel = '';
      for (const [i, railway] of network.manifest.railways.entries()) {
        if (!railway.hasService) continue;
        for (const stop of railway.stations) {
          network.sampleAt(i, stop.arc, out);
          if (out.y < deepest) {
            deepest = out.y;
            deepestLabel = railway.label;
          }
        }
      }
      assert.ok(
        deepestLabel.includes('大江戸'),
        `deepest station is on ${deepestLabel} at ${deepest.toFixed(1)} m`,
      );
      assert.ok(deepest < -35, `only ${deepest.toFixed(1)} m down`);
    });

    test('only lines with real evidence get a depth', async () => {
      const network = new Network(
        parseStn<TimetableManifest>(await load(TIMETABLES)),
      );
      const out = {x: 0, y: 0, z: 0};

      let below = 0;
      let total = 0;
      let deepest = 0;
      // Keyed by id, not label: two railways can share a display name. JR East
      // and JR Central both have a 東海道線, and keying by label credited JR
      // East's depth under Tokyo to JR Central's line out past Atami, which
      // then failed the check below for not going near a complex.
      const linesWithDepth = new Set<string>();

      for (const [i, railway] of network.manifest.railways.entries()) {
        if (!railway.hasService) continue;
        for (const stop of railway.stations) {
          network.sampleAt(i, stop.arc, out);
          total++;
          if (out.y < -0.5) {
            below++;
            linesWithDepth.add(railway.id);
          }
          deepest = Math.min(deepest, out.y);
        }
      }

      // A loose ceiling, and deliberately so. It scales with how much of the
      // city is modelled — one complex put 2% of stops underground, five put
      // 6% — so it can only ever catch a runaway. The precise version of this
      // claim is the per-line check below: a line may go underground only if it
      // passes through a complex we have actually modelled.
      assert.ok(
        below / total < 0.12,
        `${((below / total) * 100).toFixed(1)}% of stops are underground; ` +
          'depth should be the rare, evidenced case',
      );
      assert.ok(below > 10, `only ${below} stops got a depth at all`);

      // Every line that went below ground must actually run through a complex
      // we have modelled. Checked against the assets rather than a list of line
      // names: the names change every time a complex is added, the invariant
      // does not, and "depth only where there is evidence" is the invariant.
      const boxes: Array<[number, number, number, number]> = [];
      for (const name of ['shinjuku', 'shibuya', 'tokyo']) {
        const path = join(ROOT, 'assets', `complex-${name}.stn`);
        if (!existsSync(path)) continue;
        const complex = parseStn<{
          bounds: [number, number, number, number, number, number];
        }>(await load(path));
        const [minX, , minZ, maxX, , maxZ] = complex.manifest.bounds;
        boxes.push([minX, minZ, maxX, maxZ]);
      }
      assert.ok(boxes.length > 0, 'no complexes to justify any depth');

      // Generous, because depth ramps back to the surface over ~900 m of arc
      // either side of the mapped section.
      const REACH_M = 1500;
      for (const [i, railway] of network.manifest.railways.entries()) {
        if (!linesWithDepth.has(railway.id)) continue;
        let touches = false;
        for (const stop of railway.stations) {
          network.sampleAt(i, stop.arc, out);
          for (const [minX, minZ, maxX, maxZ] of boxes) {
            const dx = Math.max(minX - out.x, 0, out.x - maxX);
            const dz = Math.max(minZ - out.z, 0, out.z - maxZ);
            if (Math.hypot(dx, dz) < REACH_M) touches = true;
          }
          if (touches) break;
        }
        assert.ok(
          touches,
          `${railway.label} got a depth without passing through a modelled ` +
            'complex — something is inventing depth',
        );
      }

      // Nothing deeper than the deepest thing in Tokyo, by a wide margin.
      assert.ok(deepest > -60, `something reached ${deepest.toFixed(1)} m`);
    });
  },
);

/**
 * Shibuya is a stack, and the stack is the point of modelling it.
 *
 * Two of its railways have no platforms of their own — Hanzomon shares with
 * Tokyu Den-en-toshi, Fukutoshin with Tokyu Toyoko — so if the depths of a pair
 * ever disagree, one of them is standing in mid-air next to a platform it is
 * supposed to be berthed at.
 */
describe(
  'Shibuya, top to bottom',
  {skip: ready ? false : 'assets not built'},
  () => {
    const load = async (path: string) => {
      const buf = await readFile(path);
      return buf.buffer.slice(
        buf.byteOffset,
        buf.byteOffset + buf.byteLength,
      ) as ArrayBuffer;
    };

    test('every line arrives at the level it actually serves', async () => {
      const network = new Network(
        parseStn<TimetableManifest>(await load(TIMETABLES)),
      );
      const out = {x: 0, y: 0, z: 0};
      const heightOf = (label: string) => {
        const index = network.manifest.railways.findIndex(
          r => r.label === label,
        );
        assert.ok(index >= 0, `${label} is missing`);
        const stop = network.manifest.railways[index]!.stations.find(
          s => s.title === '渋谷',
        );
        assert.ok(stop, `${label} does not call at 渋谷`);
        network.sampleAt(index, stop.arc, out);
        return out.y;
      };

      // Ginza is the one people remember: a subway on a viaduct above the JR
      // tracks. If it ever comes out negative the elevated end of the stack has
      // been lost to a tunnel hint from further along the line.
      assert.ok(
        heightOf('3号線銀座線') > 8,
        'Ginza should be elevated at Shibuya',
      );
      assert.ok(
        heightOf('山手線') > 5,
        'Yamanote should be elevated at Shibuya',
      );
      assert.ok(heightOf('井の頭線') > 5, 'Inokashira should be elevated');

      // Shared platforms, so these must agree to within a metre.
      const pairs: Array<[string, string]> = [
        ['11号線半蔵門線', '田園都市線'],
        ['13号線副都心線', '東横線'],
      ];
      for (const [a, b] of pairs) {
        const ya = heightOf(a);
        const yb = heightOf(b);
        assert.ok(
          Math.abs(ya - yb) < 1,
          `${a} at ${ya.toFixed(1)} m and ${b} at ${yb.toFixed(1)} m share a ` +
            'platform and cannot be at different depths',
        );
        assert.ok(
          ya < -10,
          `${a} should be well underground, not ${ya.toFixed(1)}`,
        );
      }

      // And the whole stack should span something like the 40 m it really does.
      const spread = heightOf('3号線銀座線') - heightOf('13号線副都心線');
      assert.ok(spread > 35, `Shibuya spans only ${spread.toFixed(1)} m`);
    });
  },
);
