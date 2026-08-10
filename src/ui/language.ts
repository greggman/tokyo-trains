/**
 * Which language place names are shown in.
 *
 * This covers **names** — stations, lines, operators — not the surrounding
 * chrome, which stays in English. A station has two real names: 新宿 is what the
 * signs say, Shinjuku is what a visitor can pronounce and search for. Neither is
 * a translation of the other and neither is more correct, so this is a setting
 * rather than a default with an exception.
 *
 * The important property is that it applies to *everything at once*. Showing the
 * legend in Japanese and the map in romaji is worse than either alone: the same
 * line reads as two different lines depending on where you look at it.
 */

export type Language = 'ja' | 'en';

const STORAGE_KEY = 'tsubway.language';

/** Languages whose readers can read the names as written. */
const READS_KANJI = ['ja', 'zh'];

/**
 * localStorage throws rather than returning null in a few real situations —
 * Safari's private browsing, storage disabled by policy, an iframe without
 * third-party storage access. A preference is not worth failing to start over.
 */
function readStored(): Language | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === 'ja' || stored === 'en' ? stored : null;
  } catch {
    return null;
  }
}

export function storeLanguage(language: Language): void {
  try {
    localStorage.setItem(STORAGE_KEY, language);
  } catch {
    // Preference will not persist. Nothing else changes.
  }
}

/**
 * The stored choice if there is one, otherwise a guess from the browser.
 *
 * Guessed from the *first* preferred language only. Somebody whose list is
 * `['en', 'ja']` has said they would rather read English, and honouring the
 * later entry would override an explicit preference with an inferred one.
 */
export function preferredLanguage(): Language {
  const stored = readStored();
  if (stored) return stored;

  const tags = navigator.languages?.length
    ? navigator.languages
    : [navigator.language];
  const first = (tags[0] ?? '').toLowerCase();
  return READS_KANJI.some(code => first.startsWith(code)) ? 'ja' : 'en';
}

/**
 * Pick a name, falling back to the other language when one is missing.
 *
 * Coverage is not complete in either direction — OSM has no English name for a
 * few branch lines, and the basemap categories were authored in English — so a
 * blank is always possible. Showing the name we do have beats showing nothing.
 */
export function nameIn(
  language: Language,
  ja: string | undefined,
  en: string | undefined,
): string {
  const preferred = language === 'ja' ? ja : en;
  return preferred || en || ja || '';
}
