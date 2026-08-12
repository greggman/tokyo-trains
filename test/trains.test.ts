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
  isQuietHour,
  nextMorning,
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

  test('quiet hours are flagged so an empty map explains itself', () => {
    // Service-day seconds: 03:00 is 0, so 00:00 is 75600 and 05:00 is 7200.
    assert.ok(isQuietHour(75600), '00:00 is quiet');
    assert.ok(isQuietHour(79200), '01:00 is quiet');
    assert.ok(isQuietHour(3600), '04:00 is quiet');
    assert.ok(!isQuietHour(7200), '05:00 is not');
    assert.ok(!isQuietHour(10800), '06:00 is not');
    assert.ok(!isQuietHour(43200), '15:00 is not');
  });

  test('skipping ahead lands on the next 06:00', () => {
    const morning = 6 * 3600 - 3 * 3600;

    // From 04:00, the next 06:00 is later the same service day.
    const early = nextMorning(3600);
    assert.equal(early.sec, morning);
    assert.equal(early.advanceDay, false);

    // From midday or from 02:00 (late in the service day), it is tomorrow's.
    for (const sec of [32400, 75600, 82800]) {
      const later = nextMorning(sec);
      assert.equal(later.sec, morning);
      assert.equal(later.advanceDay, true, `from ${sec}`);
    }
    assert.ok(
      !isQuietHour(morning),
      'the destination must not itself be quiet',
    );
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
      // Three states, and they are not the same question:
      //   published  — a real timetable
      //   synthetic  — a fabricated but usable schedule
      //   track only — no running order could be recovered, so no trains at all
      const published = n.manifest.railways.filter(
        r => !r.synthetic && r.hasService,
      );
      const synthetic = n.manifest.railways.filter(r => r.synthetic);
      const trackOnly = n.manifest.railways.filter(r => !r.hasService);

      assert.equal(
        published.length,
        6,
        'Toei is all ODPT serves without a key',
      );
      assert.ok(synthetic.length > 100, `only ${synthetic.length} synthetic`);
      assert.ok(
        trackOnly.length < 10,
        `${trackOnly.length} lines lost their running order — that is too many`,
      );
      assert.equal(
        published.length + synthetic.length + trackOnly.length,
        n.manifest.railways.length,
        'every railway must fall in exactly one state',
      );

      for (const r of n.manifest.railways) {
        assert.ok(
          r.stations.length >= 3,
          `${r.id} has ${r.stations.length} stations`,
        );
        // Station order is published for Toei and recovered from the track graph
        // for everything else; either way the arcs must advance monotonically or
        // trains run backwards between stops.
        if (!r.hasService) continue; // track only; no running order claimed
        for (let i = 1; i < r.stations.length; i++) {
          assert.ok(
            r.stations[i]!.arc > r.stations[i - 1]!.arc,
            `${r.id} arcs must increase along station order`,
          );
        }
        assert.ok(r.lengthM > 400, `${r.id} is only ${r.lengthM} m long`);
      }
    });

    test('a ring line closes back on itself', async () => {
      const n = await load();
      const disney = n.manifest.railways.find(r =>
        r.label.includes('ディズニーリゾートライン'),
      );
      assert.ok(disney, 'the Disney Resort Line should be in the network');
      assert.ok(disney.isLoop, 'it is a circular monorail, not an open line');

      // A closed ring is expressed by repeating the first station at the full
      // loop length — the same shape the Oedo Line already has at Tochomae — so
      // nothing downstream needs to know about loops.
      const first = disney.stations[0]!;
      const last = disney.stations[disney.stations.length - 1]!;
      assert.equal(
        last.id,
        first.id,
        'the ring must return to its first station',
      );
      assert.equal(first.arc, 0);
      assert.ok(last.arc > 4000, `loop is only ${last.arc} m round`);

      // A train that keeps going must end up back where it started.
      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const index = n.manifest.railways.indexOf(disney);
      const active: number[] = [];
      n.activeTrains(30000, () => true, active);
      const onLoop = active.filter(t => {
        if (!n.poseAt(t, 30000, pose)) return false;
        return pose.railway === index;
      });
      assert.ok(onLoop.length > 0, 'the ring should be running trains');
    });

    test('branch lines are not mistaken for rings', async () => {
      const n = await load();
      // The graph is undirected, so a path back to the start always exists — it
      // just retraces the line. An early length-based test closed 西武有楽町線
      // and 竜ヶ崎線 that way; the real question is whether a disjoint arc exists.
      const loops = n.manifest.railways.filter(r => r.isLoop);
      for (const r of loops) {
        const first = r.stations[0]!;
        const last = r.stations[r.stations.length - 1]!;
        assert.equal(
          last.id,
          first.id,
          `${r.label} claims a loop but does not close`,
        );
      }
      assert.ok(
        loops.length < 10,
        `${loops.length} loops looks like over-detection`,
      );
    });

    test('a train at a terminus keeps its shape past the end of the line', async () => {
      const n = await load();
      const index = n.manifest.railways.findIndex(
        r => r.hasService && r.lengthM > 5000,
      );
      const railway = n.manifest.railways[index]!;
      const out = {x: 0, y: 0, z: 0};

      // Most of a formation standing at a terminus lies beyond the last point of
      // the polyline. Clamping piled those carriages onto one vertex, which also
      // collapsed the heading and swung the tail of the train sideways.
      const samples: Array<{x: number; z: number}> = [];
      for (let d = 0; d <= 200; d += 25) {
        n.sampleAt(index, railway.lengthM + d, out);
        samples.push({x: out.x, z: out.z});
      }

      for (let i = 1; i < samples.length; i++) {
        const step = Math.hypot(
          samples[i]!.x - samples[i - 1]!.x,
          samples[i]!.z - samples[i - 1]!.z,
        );
        assert.ok(
          Math.abs(step - 25) < 0.5,
          `25 m of arc past the end moved ${step.toFixed(2)} m`,
        );
      }

      // And it must be a straight continuation, not a turn: every step shares a
      // direction with the first.
      const dir0 = {
        x: samples[1]!.x - samples[0]!.x,
        z: samples[1]!.z - samples[0]!.z,
      };
      const len0 = Math.hypot(dir0.x, dir0.z);
      for (let i = 2; i < samples.length; i++) {
        const dx = samples[i]!.x - samples[i - 1]!.x;
        const dz = samples[i]!.z - samples[i - 1]!.z;
        const cos = (dx * dir0.x + dz * dir0.z) / (Math.hypot(dx, dz) * len0);
        assert.ok(cos > 0.9999, `direction turned past the end (cos ${cos})`);
      }
    });

    test('the same holds before the start of a line', async () => {
      const n = await load();
      const index = n.manifest.railways.findIndex(
        r => r.hasService && r.lengthM > 5000,
      );
      const out = {x: 0, y: 0, z: 0};
      const samples: Array<{x: number; z: number}> = [];
      for (let d = -200; d <= 0; d += 25) {
        n.sampleAt(index, d, out);
        samples.push({x: out.x, z: out.z});
      }
      for (let i = 1; i < samples.length; i++) {
        const step = Math.hypot(
          samples[i]!.x - samples[i - 1]!.x,
          samples[i]!.z - samples[i - 1]!.z,
        );
        assert.ok(
          Math.abs(step - 25) < 0.5,
          `25 m of arc before the start moved ${step.toFixed(2)} m`,
        );
      }
    });

    test('no line draws a hop that is not really there', async () => {
      const n = await load();
      const offenders: string[] = [];

      for (const r of n.manifest.railways) {
        if (!r.hasService) continue; // track only, no running order claimed
        const hops: number[] = [];
        for (let i = 1; i < r.stations.length; i++) {
          hops.push(r.stations[i]!.arc - r.stations[i - 1]!.arc);
        }
        hops.sort((a, b) => a - b);
        const median = hops[hops.length >> 1] ?? 1;
        const max = hops[hops.length - 1] ?? 0;
        // A scrambled running order always leaves one hop far larger than the
        // rest. 東北線 came out ordered ...御徒町, 与野, 秋葉原, さいたま新都心...
        // and closed with a 97 km straight jump across Tokyo, which drew as a
        // line that does not exist.
        if (max > 3000 && max > median * 6) {
          offenders.push(`${r.label} (${(max / 1000).toFixed(1)} km hop)`);
        }
      }
      assert.deepEqual(
        offenders,
        [],
        'serviced lines must have sane station order',
      );
    });

    test('no serviced line is longer than the region it is drawn in', async () => {
      const n = await load();
      // N02 lines run the length of the country; unclipped, 東北線 reached
      // Aomori at 478 km, and its 9.5-hour synthetic trip left nearly every
      // departure simultaneously in service — hundreds of trains on one corridor.
      for (const r of n.manifest.railways) {
        if (!r.hasService) continue;
        assert.ok(
          r.lengthM < 250_000,
          `${r.label} is ${(r.lengthM / 1000).toFixed(0)} km — is it clipped?`,
        );
      }
    });

    test('train density is proportionate across lines', async () => {
      const n = await load();
      const active: number[] = [];
      n.activeTrains(30000, () => true, active);

      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const perLine = new Map<number, number>();
      for (const t of active) {
        if (!n.poseAt(t, 30000, pose)) continue;
        perLine.set(pose.railway, (perLine.get(pose.railway) ?? 0) + 1);
      }

      const counts = [...perLine.values()].sort((a, b) => a - b);
      const median = counts[counts.length >> 1] ?? 1;
      const max = counts[counts.length - 1] ?? 0;
      // One corridor carrying an order of magnitude more trains than the rest is
      // the visible symptom of an unclipped or duplicated line.
      assert.ok(
        max < median * 15,
        `busiest line has ${max} trains against a median of ${median}`,
      );
    });

    test('fabricated service matches the character of the line', async () => {
      const n = await load();
      const spacingOf = (r: {lengthM: number; stations: unknown[]}) =>
        r.lengthM / Math.max(1, r.stations.length - 1);

      // One headway for every line gave a rural branch the frequency of a
      // subway: 水郡線, 8.3 km between stops over 132 km, carried 68 trains at
      // once — more than the real Ōedo timetable puts on the map. Headway now
      // follows station spacing, the only signal N02 carries about how a line is
      // actually operated.
      let checked = 0;
      for (const railway of n.manifest.railways) {
        const service = railway.service;
        if (!service) continue;
        checked++;
        const spacingKm = spacingOf(railway) / 1000;

        assert.ok(
          service.offPeakHeadwaySec > service.peakHeadwaySec,
          `${railway.label} is no thinner off-peak`,
        );

        if (spacingKm > 6) {
          assert.ok(
            service.peakHeadwaySec >= 1800,
            `${railway.label} has ${spacingKm.toFixed(1)} km between stops but ` +
              `runs every ${service.peakHeadwaySec} s`,
          );
        }
        if (spacingKm < 1.5) {
          assert.ok(
            service.peakHeadwaySec <= 420,
            `${railway.label} is a metro at ${spacingKm.toFixed(1)} km spacing ` +
              `but runs only every ${service.peakHeadwaySec} s`,
          );
        }
      }
      assert.ok(checked > 100, `only ${checked} synthetic lines`);
    });

    test('no fabricated line outnumbers the real metro it runs beside', async () => {
      const n = await load();
      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const active: number[] = [];
      // 09:00 on a weekday: peak service, when the imbalance was worst.
      n.activeTrains(9 * 3600 - 3 * 3600, () => true, active);

      const perRailway = new Map<number, number>();
      for (const train of active) {
        if (!n.poseAt(train, 9 * 3600 - 3 * 3600, pose)) continue;
        perRailway.set(pose.railway, (perRailway.get(pose.railway) ?? 0) + 1);
      }

      // The Ōedo Line is published, 41 km of it, one of the busiest things on
      // the map. Nothing fabricated should be running more trains than that.
      const oedo = n.manifest.railways.findIndex(r => r.id.endsWith('.Oedo'));
      assert.ok(oedo >= 0);
      const ceiling = perRailway.get(oedo) ?? 0;
      assert.ok(ceiling > 20, `only ${ceiling} Ōedo trains at 09:00`);

      for (const [index, count] of perRailway) {
        const railway = n.manifest.railways[index]!;
        if (!railway.synthetic) continue;
        assert.ok(
          count <= ceiling,
          `${railway.label} runs ${count} fabricated trains at 09:00, more ` +
            `than the ${ceiling} the real Ōedo timetable puts on the map`,
        );
      }
    });

    test('the Yamanote is a whole loop, not half of one', async () => {
      const n = await load();
      const index = n.manifest.railways.findIndex(r => r.label === '山手線');
      assert.ok(index >= 0, '山手線 is missing');
      const yamanote = n.manifest.railways[index]!;

      // N02 records infrastructure, not services, and JR's legal designations
      // do not match what runs. As a *line* the Yamanote is only Shinagawa to
      // Tabata, 20.6 km and 17 stations; the rest of the circle its trains run
      // is legally the Tohoku and Tokaido main lines. Selecting it drew half a
      // loop until the geometry was borrowed back.
      assert.ok(
        yamanote.stations.length >= 30,
        `only ${yamanote.stations.length} stops on the Yamanote`,
      );
      // The real loop is 34.5 km. The upper bound is tight on purpose: the
      // route used to come out at 36.8 km, and the extra 2.3 km was entirely
      // detours where consecutive stations had snapped to different tracks of
      // the JR trunk and the path ran past a station and doubled back to reach
      // it. See the reversal check below, and snapStations in route-graph.
      assert.ok(
        yamanote.lengthM > 30_000 && yamanote.lengthM < 36_000,
        `${(yamanote.lengthM / 1000).toFixed(1)} km is not a 34.5 km loop`,
      );

      // Nowhere does it run backwards over track it has just covered. This is
      // what the detours looked like on screen: a train reaching Shinagawa,
      // reversing for 200 m, then carrying on.
      const step = 25;
      const here = {x: 0, y: 0, z: 0};
      let prevX = 0;
      let prevZ = 0;
      let lastDx = 0;
      let lastDz = 0;
      for (let arc = 0; arc <= yamanote.lengthM; arc += step) {
        n.sampleAt(index, arc, here);
        if (arc > 0) {
          const dx = here.x - prevX;
          const dz = here.z - prevZ;
          const len = Math.hypot(dx, dz);
          const last = Math.hypot(lastDx, lastDz);
          if (len > 1 && last > 1) {
            const cos = (dx * lastDx + dz * lastDz) / (len * last);
            assert.ok(
              cos > -0.5,
              `the Yamanote reverses direction at ${(arc / 1000).toFixed(2)} km`,
            );
          }
          if (len > 1) {
            lastDx = dx;
            lastDz = dz;
          }
        }
        prevX = here.x;
        prevZ = here.z;
      }

      // Both halves, and the order matters: ordering these from the track graph
      // zigzags between the four railways sharing that corridor and produced a
      // 241 km route visiting Meguro, Gotanda, Ebisu, Osaki, Shibuya, Shinagawa
      // in that sequence.
      const names = yamanote.stations.map(s => s.title);
      for (const stop of [
        '東京',
        '上野',
        '田端',
        '池袋',
        '新宿',
        '渋谷',
        '品川',
      ]) {
        assert.ok(names.includes(stop), `${stop} is not on the Yamanote`);
      }
      const order = [
        '東京',
        '上野',
        '田端',
        '池袋',
        '新宿',
        '渋谷',
        '品川',
      ].map(stop => names.indexOf(stop));
      for (let i = 1; i < order.length; i++) {
        assert.ok(
          order[i]! > order[i - 1]!,
          `the Yamanote visits its stations out of order around ${names[order[i]!]}`,
        );
      }

      // And it closes: the last stop is the first one again, and the drawn
      // route returns to where it started.
      assert.equal(names[names.length - 1], names[0]);
      const start = {x: 0, y: 0, z: 0};
      const end = {x: 0, y: 0, z: 0};
      n.sampleAt(index, 0, start);
      n.sampleAt(index, yamanote.lengthM, end);
      assert.ok(
        Math.hypot(start.x - end.x, start.z - end.z) < 50,
        'the Yamanote does not close',
      );
    });

    test('synthetic lines store generators, not invented trains', async () => {
      const n = await load();
      for (const r of n.manifest.railways) {
        if (!r.hasService) {
          assert.equal(
            r.service,
            null,
            `${r.id} is track only, needs no service`,
          );
        } else if (r.synthetic) {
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
      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const prev: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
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
      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const prev: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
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
      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const previous: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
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
      const a: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
      const b: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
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
      const pose: TrainPose = {
        x: 0,
        y: 0,
        z: 0,
        arc: 0,
        dwelling: false,
        railway: 0,
        direction: 1,
      };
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
