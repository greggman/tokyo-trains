/**
 * Language preference: what we pick, and how names fall back.
 *
 * The bug this follows is a legend that was English for the six Toei lines and
 * Japanese for the other 141, with romanised names on the map — internally
 * consistent nowhere. Coverage in both languages is therefore a build-time
 * property, checked here against the asset rather than hoped for.
 */
import {test, suite, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStn} from '../src/assets/stn.ts';
import type {TimetableManifest} from '../src/transit/trains.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Replace a global. Node 24 defines a real `navigator` as a getter-only
 * property, so plain assignment throws rather than overwriting it.
 */
function define(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

/**
 * A minimal DOM stand-in. `language.ts` reads `localStorage` and
 * `navigator.languages`, both of which are ambient in the browser.
 */
function withEnvironment(languages: string[], stored?: string | null) {
  const store = new Map<string, string>();
  if (stored) store.set('tsubway.language', stored);
  define('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  define('navigator', {languages, language: languages[0]});
  return store;
}

/** Imported fresh each time so it re-reads the environment above. */
async function language() {
  return import(`../src/ui/language.ts?${Math.random()}`);
}

suite('language preference', () => {
  beforeEach(() => withEnvironment(['en-US']));

  test('readers of Japanese and Chinese get the names as written', async () => {
    for (const tag of ['ja', 'ja-JP', 'zh', 'zh-CN', 'zh-Hant-TW']) {
      withEnvironment([tag]);
      const {preferredLanguage} = await language();
      assert.equal(preferredLanguage(), 'ja', `${tag} should default to ja`);
    }
  });

  test('everyone else gets romaji', async () => {
    for (const tag of ['en-US', 'fr-FR', 'ko-KR', 'de', '']) {
      withEnvironment([tag]);
      const {preferredLanguage} = await language();
      assert.equal(preferredLanguage(), 'en', `${tag} should default to en`);
    }
  });

  test('only the first preferred language counts', async () => {
    // Somebody whose list is ['en', 'ja'] has said they would rather read
    // English; honouring the later entry would override a stated preference
    // with an inferred one.
    withEnvironment(['en-GB', 'ja-JP']);
    const {preferredLanguage} = await language();
    assert.equal(preferredLanguage(), 'en');
  });

  test('a stored choice beats the browser', async () => {
    withEnvironment(['ja-JP'], 'en');
    const {preferredLanguage} = await language();
    assert.equal(preferredLanguage(), 'en');
  });

  test('storage that throws does not break startup', async () => {
    define('localStorage', {
      getItem() {
        throw new Error('storage disabled');
      },
      setItem() {
        throw new Error('storage disabled');
      },
    });
    define('navigator', {languages: ['ja'], language: 'ja'});
    const {preferredLanguage, storeLanguage} = await language();
    assert.equal(preferredLanguage(), 'ja');
    assert.doesNotThrow(() => storeLanguage('en'));
  });

  test('a missing name falls back to the other language', async () => {
    const {nameIn} = await language();
    assert.equal(nameIn('en', '新宿線', 'Shinjuku Line'), 'Shinjuku Line');
    assert.equal(nameIn('ja', '新宿線', 'Shinjuku Line'), '新宿線');
    // Empty, not just undefined: OSM records an absent name as an empty string.
    assert.equal(nameIn('en', '新宿線', ''), '新宿線');
    assert.equal(nameIn('ja', '', 'Shinjuku Line'), 'Shinjuku Line');
    assert.equal(nameIn('en', undefined, undefined), '');
  });
});

suite('every name exists in both languages', () => {
  const load = async (name: string) => {
    const buf = await readFile(join(ROOT, 'assets', name));
    return parseStn<TimetableManifest>(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    );
  };

  test('every railway has a Japanese and an English name', async () => {
    const file = await load('timetables.stn');
    const missing = file.manifest.railways.filter(r => !r.label || !r.labelEn);
    assert.deepEqual(
      missing.map(r => `${r.operator} ${r.label}`),
      [],
      'railways with no English name — the legend would be half-translated',
    );
  });

  test('every operator has an English name', async () => {
    const file = await load('timetables.stn');
    const missing = new Set(
      file.manifest.railways.filter(r => !r.operatorEn).map(r => r.operator),
    );
    assert.deepEqual([...missing], []);
  });

  test('English names are actually latin', async () => {
    const file = await load('timetables.stn');
    const bad: string[] = [];
    for (const railway of file.manifest.railways) {
      if (!/[A-Za-z]/.test(railway.labelEn)) bad.push(railway.labelEn);
      if (!/[A-Za-z]/.test(railway.operatorEn)) bad.push(railway.operatorEn);
    }
    assert.deepEqual(bad, []);
  });

  test('basemap styles are labelled in both languages', async () => {
    const buf = await readFile(join(ROOT, 'assets', 'basemap.stn'));
    const file = parseStn<{styles: Array<{label: string; labelJa: string}>}>(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    );
    for (const style of file.manifest.styles) {
      assert.ok(style.label, 'a basemap style has no English label');
      assert.ok(style.labelJa, `${style.label} has no Japanese label`);
    }
  });

  test('two operators sharing a line name keep distinct English ones', async () => {
    const file = await load('timetables.stn');
    // Both Toei and Seibu run a 新宿線; matching OSM without regard to operator
    // resolved them to the same name, and Chiba Monorail's 1号線 came back as
    // "Tokyo Metro".
    const shinjuku = file.manifest.railways.filter(r => r.label === '新宿線');
    assert.equal(shinjuku.length, 2);
    assert.notEqual(shinjuku[0]!.labelEn, shinjuku[1]!.labelEn);

    const chiba = file.manifest.railways.filter(
      r => r.operator === '千葉都市モノレール',
    );
    assert.ok(chiba.length > 0);
    for (const line of chiba) {
      assert.ok(
        line.labelEn.includes('Chiba'),
        `${line.label} resolved to "${line.labelEn}"`,
      );
    }
  });
});
