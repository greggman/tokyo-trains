/**
 * Station naming and importance, checked against the built asset.
 *
 * The label layer is only as good as this data, and both halves of it fail
 * quietly: a missing English name falls back to Japanese and simply looks like a
 * language toggle that did not work, and a missing `areaMajor` flag means a hub
 * silently stops being labelled at the zoom where it is the only thing to label.
 */
import {test, suite} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStn} from '../src/assets/stn.ts';
import type {TimetableManifest} from '../src/transit/trains.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSET = join(ROOT, 'assets', 'timetables.stn');
const CURATED = join(ROOT, 'data', 'curated', 'major-stations.json');

const load = async () => {
  const buf = await readFile(ASSET);
  return parseStn<TimetableManifest>(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  );
};

suite('station labels', () => {
  test('every area has both names, and almost all are romanised', async () => {
    const file = await load();
    const {areaNames, areaNamesEn} = file.manifest;
    assert.equal(areaNames.length, areaNamesEn.length);
    assert.ok(areaNames.length > 1000, `only ${areaNames.length} areas`);

    let romanised = 0;
    for (let i = 0; i < areaNames.length; i++) {
      assert.ok(
        areaNamesEn[i],
        `area ${i} (${areaNames[i]}) has no name at all`,
      );
      // Where OSM had nothing, the English name falls back to the Japanese one,
      // so "romanised" means the two genuinely differ.
      if (areaNamesEn[i] !== areaNames[i]) romanised++;
    }
    const ratio = romanised / areaNames.length;
    assert.ok(
      ratio > 0.9,
      `only ${(ratio * 100).toFixed(0)}% of areas have an English name; ` +
        'run `npm run fetch:stations`',
    );
  });

  test('romanised names are readable without Japanese', async () => {
    const file = await load();
    const {areaNames, areaNamesEn} = file.manifest;
    // Testing for the presence of latin rather than the absence of CJK: a few
    // OSM names legitimately keep the fullwidth interpunct, as in
    // "Haneda Airport Terminal 1・2", and that is still a romanised name.
    const bad: string[] = [];
    for (let i = 0; i < areaNamesEn.length; i++) {
      if (areaNamesEn[i] === areaNames[i]) continue; // fallback, not a match
      if (!/[A-Za-z]/.test(areaNamesEn[i]!)) bad.push(areaNamesEn[i]!);
    }
    assert.deepEqual(bad, [], 'English names with no latin letters');
  });

  test('every curated hub exists and is flagged', async () => {
    const file = await load();
    const curated = JSON.parse(await readFile(CURATED, 'utf8')) as {
      always: string[];
    };
    const major = file.u8('areaMajor');
    const {areaNames} = file.manifest;

    for (const name of curated.always) {
      const index = areaNames.indexOf(name);
      assert.ok(index >= 0, `${name} is not a station area at all`);
      assert.equal(major[index], 1, `${name} is not flagged as major`);
    }

    // Compared as a set of names, not a count: 新宿 and 東京 each cluster into
    // two areas at a 320 m radius, so eight records carry six names. That is
    // why the label layer dedupes on the Japanese name.
    const flagged = new Set<string>();
    for (let i = 0; i < major.length; i++) {
      if (major[i] === 1) flagged.add(areaNames[i]!);
    }
    assert.deepEqual(
      [...flagged].sort(),
      [...curated.always].sort(),
      'the always-visible tier does not match the curated list',
    );
  });

  test('a split hub keeps one label, in either language', async () => {
    const file = await load();
    const {areaNames, areaNamesEn} = file.manifest;
    // The specific case the dedupe exists for: the two halves of 東京 carry
    // different English spellings, so deduping on display text would miss it.
    const spellings = new Set(
      areaNamesEn.filter((_, i) => areaNames[i] === '東京'),
    );
    assert.ok(
      spellings.size > 1,
      'expected the split 東京 clusters to disagree on romanisation; if this ' +
        'now passes, the dedupe could safely key on display text',
    );
  });

  test('area railway membership is a well-formed ragged array', async () => {
    const file = await load();
    const starts = file.u32('areaRailwayStarts');
    const railways = file.u16('areaRailways');
    const lines = file.u8('areaLines');
    assert.equal(starts.length, lines.length + 1);
    assert.equal(starts[starts.length - 1], railways.length);

    const railwayCount = file.manifest.railways.length;
    for (let i = 0; i < lines.length; i++) {
      const from = starts[i]!;
      const to = starts[i + 1]!;
      assert.ok(to >= from, `area ${i} has a negative-length range`);
      // areaLines is clamped to a byte, so it can only disagree above 255.
      assert.equal(
        Math.min(255, to - from),
        lines[i],
        `area ${i} lists ${to - from} railways but reports ${lines[i]}`,
      );
      for (let k = from; k < to; k++) {
        assert.ok(
          railways[k]! < railwayCount,
          `area ${i} references railway ${railways[k]} of ${railwayCount}`,
        );
      }
    }
  });
});
