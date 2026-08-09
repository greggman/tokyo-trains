/**
 * The train position function is the load-bearing idea in this project: it must
 * be pure, monotonic, and continuous at run boundaries, or scrubbing the clock
 * stops being free and trains visibly jump.
 */
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStn} from '../src/assets/stn.ts';
import {
  Network,
  type TimetableManifest,
  type TrainPose,
} from '../src/transit/trains.ts';
import {
  calendarCandidates,
  toServiceMoment,
  formatServiceTime,
  isJapaneseHoliday,
} from '../src/core/time.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSET = join(ROOT, 'assets', 'timetables.stn');

describe('trapezoidal speed profile', () => {
  const D = 1200;
  const T = 90;

  test('starts at zero and finishes at the full distance', () => {
    assert.equal(Network.profileDistance(D, T, 0), 0);
    assert.equal(Network.profileDistance(D, T, T), D);
    assert.equal(Network.profileDistance(D, T, -5), 0);
    assert.equal(Network.profileDistance(D, T, T + 5), D);
  });

  test('is monotonic and continuous', () => {
    let prev = -1;
    for (let i = 0; i <= 400; i++) {
      const s = Network.profileDistance(D, T, (i / 400) * T);
      assert.ok(s >= prev - 1e-9, `went backwards at ${i}`);
      assert.ok(s <= D + 1e-6, `overshot at ${i}`);
      prev = s;
    }
  });

  test('eases rather than moving linearly', () => {
    // A linear run would cover exactly half the distance at half the time. A
    // trapezoid also does by symmetry, so compare the first quarter instead:
    // easing must put the train behind the linear prediction early on.
    const quarter = Network.profileDistance(D, T, T / 4);
    assert.ok(quarter < D / 4, `expected easing, got ${quarter} >= ${D / 4}`);
    assert.ok(Math.abs(Network.profileDistance(D, T, T / 2) - D / 2) < 1e-6);
  });

  test('degrades to a triangular profile when the schedule is too tight', () => {
    // 4 km in 60 s needs far more than 1 m/s²; it must still be smooth and exact
    // at the endpoints rather than producing NaN.
    const far = 4000;
    const fast = 60;
    assert.equal(Network.profileDistance(far, fast, 0), 0);
    assert.equal(Network.profileDistance(far, fast, fast), far);
    const mid = Network.profileDistance(far, fast, fast / 2);
    assert.ok(Number.isFinite(mid) && mid > 0 && mid < far, `mid = ${mid}`);
  });

  test('handles zero-length and zero-duration runs', () => {
    assert.equal(Network.profileDistance(0, 60, 30), 0);
    assert.equal(Network.profileDistance(500, 0, 0), 500);
  });
});

describe('service-day clock', () => {
  test('00:30 belongs to the previous service day', () => {
    const m = toServiceMoment(new Date(2026, 7, 12, 0, 30, 0));
    assert.equal(m.day.getDate(), 11, 'should fall on the 11th service day');
    assert.equal(formatServiceTime(m.sec), '00:30:00');
  });

  test('04:00 belongs to its own service day', () => {
    const m = toServiceMoment(new Date(2026, 7, 12, 4, 0, 0));
    assert.equal(m.day.getDate(), 12);
    assert.equal(formatServiceTime(m.sec), '04:00:00');
  });

  test('recognises Mountain Day and picks holiday calendars', () => {
    const mountainDay = new Date(2026, 7, 11); // 山の日, a Tuesday in 2026
    assert.ok(isJapaneseHoliday(mountainDay));
    assert.deepEqual(calendarCandidates(mountainDay), [
      'Holiday',
      'SaturdayHoliday',
    ]);

    const ordinary = new Date(2026, 7, 12);
    assert.ok(!isJapaneseHoliday(ordinary));
    assert.deepEqual(calendarCandidates(ordinary), ['Weekday']);
  });

  test('Saturday and Sunday differ', () => {
    assert.deepEqual(calendarCandidates(new Date(2026, 7, 8)), [
      'Saturday',
      'SaturdayHoliday',
    ]);
    assert.deepEqual(calendarCandidates(new Date(2026, 7, 9)), [
      'Holiday',
      'SaturdayHoliday',
    ]);
  });
});

describe(
  'Network over the real Toei timetable',
  {
    skip: existsSync(ASSET) ? false : 'run `npm run build:timetable`',
  },
  () => {
    let network: Network;

    const load = async () => {
      if (!network) {
        const buf = await readFile(ASSET);
        const copy = buf.buffer.slice(
          buf.byteOffset,
          buf.byteOffset + buf.byteLength,
        );
        network = new Network(parseStn<TimetableManifest>(copy as ArrayBuffer));
      }
      return network;
    };

    test('covers the whole Kanto network with ordered station arcs', async () => {
      const n = await load();
      const published = n.manifest.railways.filter(r => !r.synthetic);
      const synthetic = n.manifest.railways.filter(r => r.synthetic);

      assert.equal(
        published.length,
        6,
        'Toei is all ODPT serves without a key',
      );
      assert.ok(synthetic.length > 100, `only ${synthetic.length} synthetic`);

      for (const r of n.manifest.railways) {
        assert.ok(
          r.stations.length >= 3,
          `${r.id} has ${r.stations.length} stations`,
        );
        // Station order is published for Toei and recovered from the track graph
        // for everything else; either way the arcs must advance monotonically or
        // trains run backwards between stops.
        for (let i = 1; i < r.stations.length; i++) {
          assert.ok(
            r.stations[i]!.arc > r.stations[i - 1]!.arc,
            `${r.id} arcs must increase along station order`,
          );
        }
        assert.ok(r.lengthM > 400, `${r.id} is only ${r.lengthM} m long`);
      }
    });

    test('synthetic lines store generators, not invented trains', async () => {
      const n = await load();
      for (const r of n.manifest.railways) {
        if (r.synthetic) {
          assert.ok(r.service, `${r.id} is synthetic but has no parameters`);
          assert.equal(
            r.service.runSec.length,
            r.stations.length - 1,
            `${r.id} needs one run duration per hop`,
          );
        } else {
          assert.equal(
            r.service,
            null,
            `${r.id} is published, needs no generator`,
          );
        }
      }
      // Fabricated services exist only as parameters, so the stored stop table
      // still covers exactly the published trains and nothing more.
      assert.equal(n.publishedTrainCount, n.manifest.trainCount);
      assert.ok(
        n.trainCount > n.publishedTrainCount * 5,
        'synthetic services should dominate the train count',
      );
    });

    test('synthetic trains move continuously and stay on route', async () => {
      const n = await load();
      const pose: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const prev: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const active: number[] = [];
      n.activeTrains(30000, () => true, active);

      const syntheticActive = active.filter(t => n.isSynthetic(t));
      assert.ok(
        syntheticActive.length > 200,
        `only ${syntheticActive.length} synthetic trains running`,
      );

      let checked = 0;
      for (const train of syntheticActive.slice(0, 300)) {
        let have = false;
        for (let t = 30000; t < 30040; t++) {
          if (!n.poseAt(train, t, pose)) {
            have = false;
            continue;
          }
          if (have) {
            const step = Math.hypot(pose.x - prev.x, pose.z - prev.z);
            assert.ok(
              step < 40,
              `synthetic train moved ${step.toFixed(1)} m/s`,
            );
            checked++;
          }
          Object.assign(prev, pose);
          have = true;
        }
      }
      assert.ok(checked > 1000, `only ${checked} samples`);
    });

    test('no train is in service at 04:00, many are at weekday rush', async () => {
      const n = await load();
      const weekday = (i: number) => n.calendarOf(i).endsWith(':Weekday');
      const out: number[] = [];

      n.activeTrains(3600, weekday, out); // 04:00
      assert.equal(
        out.length,
        0,
        `expected no service at 04:00, got ${out.length}`,
      );

      n.activeTrains(18000, weekday, out); // 08:00
      const rush = out.length;
      n.activeTrains(39600, weekday, out); // 14:00
      const midday = out.length;

      assert.ok(rush > 100, `only ${rush} trains at weekday rush`);
      assert.ok(
        rush > midday * 1.3,
        `rush ${rush} should clearly exceed midday ${midday}`,
      );
    });

    test('positions are continuous — no train teleports between frames', async () => {
      const n = await load();
      const pose: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const prev: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const weekday = (i: number) => n.calendarOf(i).endsWith(':Weekday');
      const active: number[] = [];
      n.activeTrains(30000, weekday, active);

      let checked = 0;
      let fastest = 0;
      for (const train of active.slice(0, 200)) {
        // `have` must reset per train: comparing the tail of one train against the
        // head of the next would manufacture a teleport that never happens.
        let have = false;
        for (let t = 30000; t < 30060; t += 1) {
          if (!n.poseAt(train, t, pose)) {
            have = false;
            continue;
          }
          if (have) {
            const step = Math.hypot(pose.x - prev.x, pose.z - prev.z);
            fastest = Math.max(fastest, step);
            // Measured maximum across every train is 27.7 m/s (100 km/h); 30 is a
            // regression guard, not a physical limit. It sits above Toei's ~75 km/h
            // because ODPT publishes to the minute, so a 1.5 km run booked as
            // "60 s" implies ~90 km/h before any speed profile is applied.
            //
            // Two structural bugs this caught, both far outside the band rather
            // than marginally over it: the Oedo loop-closure collapse (27 km in one
            // second) and zero-duration tram runs (462 m in zero seconds).
            assert.ok(
              step < 30,
              `train ${train} moved ${step.toFixed(1)} m in 1 s`,
            );
            checked++;
          }
          Object.assign(prev, pose);
          have = true;
        }
      }
      assert.ok(checked > 500, `only ${checked} continuity samples`);
      assert.ok(fastest > 5, `nothing actually moved (fastest ${fastest})`);
    });

    test('a loop line resolves its repeated station to the nearer occurrence', async () => {
      const n = await load();
      const oedo = n.manifest.railways.findIndex(r => r.id.endsWith('.Oedo'));
      assert.ok(oedo >= 0);

      // Tochomae closes the Oedo Line's loop, so it appears twice in station order.
      // If a lookup collapses those to one arc, the 0.8 km hop from
      // Shinjuku-nishiguchi becomes a 27.6 km jump — which is exactly what happened.
      const tochomae = n.manifest.railways[oedo]!.stations.filter(
        s => s.id === 'odpt.Station:Toei.Oedo.Tochomae',
      );
      assert.equal(
        tochomae.length,
        2,
        'expected Tochomae twice in station order',
      );
      assert.ok(Math.abs(tochomae[0]!.arc - tochomae[1]!.arc) > 20_000);

      // No scheduled run anywhere may imply a speed only a loop bug could produce.
      const pose: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const previous: TrainPose = {
        x: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
      };
      let worst = 0;
      for (let train = 0; train < n.trainCount; train += 7) {
        let have = false;
        for (let t = 5000; t < 80000; t += 300) {
          if (!n.poseAt(train, t, pose)) {
            have = false;
            continue;
          }
          if (have)
            worst = Math.max(worst, Math.abs(pose.arc - previous.arc) / 300);
          Object.assign(previous, pose);
          have = true;
        }
      }
      assert.ok(worst < 30, `worst sustained speed ${worst.toFixed(1)} m/s`);
    });

    test('poseAt is pure — same input, same output, any order', async () => {
      const n = await load();
      const a: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const b: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const weekday = (i: number) => n.calendarOf(i).endsWith(':Weekday');
      const active: number[] = [];
      n.activeTrains(30000, weekday, active);
      const sample = active.slice(0, 50);

      // Forward pass, then the same instants in reverse: scrubbing backwards must
      // give byte-identical results or the "no state" claim is false.
      const forward: Array<[number, number]> = [];
      for (const train of sample) {
        for (let t = 30000; t < 30030; t += 3) {
          if (n.poseAt(train, t, a)) forward.push([a.x, a.z]);
        }
      }
      let k = 0;
      for (const train of sample) {
        for (let t = 30000; t < 30030; t += 3) {
          if (n.poseAt(train, t, b)) {
            const [x, z] = forward[k++]!;
            assert.equal(b.x, x);
            assert.equal(b.z, z);
          }
        }
      }
      assert.ok(k > 100, 'expected a meaningful number of samples');
    });

    test('dwelling trains sit exactly on their station arc', async () => {
      const n = await load();
      const pose: TrainPose = {x: 0, z: 0, arc: 0, dwelling: false, railway: 0};
      const weekday = (i: number) => n.calendarOf(i).endsWith(':Weekday');
      const active: number[] = [];
      n.activeTrains(30000, weekday, active);

      let dwellingSeen = 0;
      for (const train of active) {
        if (!n.poseAt(train, 30000, pose)) continue;
        if (!pose.dwelling) continue;
        dwellingSeen++;
        const arcs = n.manifest.railways[pose.railway]!.stations.map(
          s => s.arc,
        );
        const nearest = Math.min(...arcs.map(a => Math.abs(a - pose.arc)));
        assert.ok(
          nearest < 1,
          `dwelling ${nearest.toFixed(2)} m from any station`,
        );
      }
      assert.ok(
        dwellingSeen > 0,
        'expected at least one train stopped at a platform',
      );
    });
  },
);
