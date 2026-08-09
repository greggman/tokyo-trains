/**
 * Fetch ODPT reference and timetable data into data/raw/odpt/.
 *
 * Works with no credentials at all against the public CC BY 4.0 endpoint, which
 * currently serves Toei only. When an approved developer key arrives, set
 *
 *   ODPT_KEY=...  ODPT_BASE=https://api.odpt.org/api/v4
 *
 * and more operators appear with no other change. See docs/data-sources.md §2.0.
 */
import {join} from 'node:path';
import {ensureDir, RAW_ODPT} from './lib/paths.ts';
import {fetchJson, writeJson, sleep, log} from './lib/http.ts';

const BASE = process.env['ODPT_BASE'] ?? 'https://api-public.odpt.org/api/v4';
const KEY = process.env['ODPT_KEY'];

/**
 * The server truncates a response at this many items with no offset parameter to
 * page past it, so any class that can exceed it must be split by a filter instead.
 */
const RESULT_CAP = 1000;

/** Politeness delay between requests. */
const THROTTLE_MS = 150;

interface OdptObject {
  'owl:sameAs'?: string;
  [key: string]: unknown;
}

/** Classes small enough to fetch whole. */
const SIMPLE_CLASSES = [
  'odpt:Operator',
  'odpt:Railway',
  'odpt:Station',
  'odpt:RailDirection',
  'odpt:TrainType',
  'odpt:Calendar',
] as const;

/** Classes that must be paged by railway to stay under the cap. */
const PER_RAILWAY_CLASSES = [
  'odpt:StationTimetable',
  'odpt:TrainTimetable',
] as const;

function url(cls: string, params: Record<string, string> = {}): string {
  const u = new URL(`${BASE}/${cls}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (KEY) u.searchParams.set('acl:consumerKey', KEY);
  return u.toString();
}

async function get(
  cls: string,
  params?: Record<string, string>,
): Promise<OdptObject[]> {
  await sleep(THROTTLE_MS);
  const data = await fetchJson<OdptObject[]>(url(cls, params));
  if (!Array.isArray(data)) throw new Error(`${cls}: expected an array`);
  return data;
}

/** Stable order so re-fetching produces a byte-identical file when nothing changed. */
function sorted(items: OdptObject[]): OdptObject[] {
  return [...items].sort((a, b) =>
    String(a['owl:sameAs'] ?? '').localeCompare(String(b['owl:sameAs'] ?? '')),
  );
}

/**
 * Page one class by railway, and by calendar too if a single railway still hits the
 * cap. If it hits the cap even then we have no finer filter available, so say so
 * loudly rather than silently shipping a truncated timetable.
 */
async function fetchByRailway(
  cls: string,
  railways: string[],
  calendars: string[],
): Promise<OdptObject[]> {
  const out: OdptObject[] = [];

  for (const railway of railways) {
    const batch = await get(cls, {'odpt:railway': railway});

    if (batch.length < RESULT_CAP) {
      log(`    ${railway} — ${batch.length}`);
      out.push(...batch);
      continue;
    }

    // The truncated batch still names the calendars this railway actually uses,
    // which is a handful rather than the ~100 defined system-wide. Fall back to
    // the full list only if the batch somehow named none.
    const seen = [
      ...new Set(
        batch
          .map(o => o['odpt:calendar'])
          .filter((c): c is string => typeof c === 'string'),
      ),
    ];
    const candidates = seen.length > 0 ? seen : calendars;

    log(
      `    ${railway} — hit the ${RESULT_CAP} cap, splitting by ${candidates.length} calendars`,
    );
    for (const calendar of candidates) {
      const part = await get(cls, {
        'odpt:railway': railway,
        'odpt:calendar': calendar,
      });
      if (part.length >= RESULT_CAP) {
        throw new Error(
          `${cls} for ${railway}/${calendar} still returned ${part.length} items — ` +
            'no finer filter is available, so this result is truncated. ' +
            'Add a narrower query before trusting this data.',
        );
      }
      if (part.length > 0) log(`      ${calendar} — ${part.length}`);
      out.push(...part);
    }
  }

  return out;
}

async function main(): Promise<void> {
  await ensureDir(RAW_ODPT);

  log(`ODPT base : ${BASE}`);
  log(`API key   : ${KEY ? 'set' : 'none (public CC BY 4.0 subset)'}`);
  log('');

  const collected = new Map<string, OdptObject[]>();

  for (const cls of SIMPLE_CLASSES) {
    const items = await get(cls);
    if (items.length >= RESULT_CAP) {
      log(
        `  WARNING ${cls} returned ${items.length} items — at or over the cap, may be truncated`,
      );
    }
    log(`  ${cls} — ${items.length}`);
    collected.set(cls, items);
  }

  const railways = (collected.get('odpt:Railway') ?? [])
    .map(r => String(r['owl:sameAs'] ?? ''))
    .filter(Boolean);
  const calendars = (collected.get('odpt:Calendar') ?? [])
    .map(c => String(c['owl:sameAs'] ?? ''))
    .filter(Boolean);

  if (railways.length === 0)
    throw new Error('no railways returned — cannot page timetables');

  for (const cls of PER_RAILWAY_CLASSES) {
    log(`  ${cls} — paging ${railways.length} railways`);
    collected.set(cls, await fetchByRailway(cls, railways, calendars));
  }

  let total = 0;
  for (const [cls, items] of collected) {
    const name = cls.replace('odpt:', '') + '.json';
    await writeJson(join(RAW_ODPT, name), sorted(items));
    total += items.length;
  }

  const operators = new Set(
    [...collected.values()]
      .flat()
      .map(o => o['odpt:operator'])
      .filter((o): o is string => typeof o === 'string'),
  );

  log('');
  log(`Wrote ${collected.size} files, ${total} objects to ${RAW_ODPT}`);
  log(`Operators present: ${[...operators].sort().join(', ') || '(none)'}`);
  if (!KEY) {
    log('');
    log(
      'Only the CC BY 4.0 subset was fetched. Set ODPT_KEY and ODPT_BASE once the',
    );
    log('developer account is approved to pick up the remaining operators.');
  }
}

await main();
