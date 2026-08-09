/**
 * How many carriages a train has, and how big they are.
 *
 * Neither ODPT's key-free subset nor N02 carries formation data, so this is a
 * small reviewed table with a sensible default. The numbers are ordinary service
 * formations, not the longest a line can run — Tokyo lines vary formation by time
 * of day and by service type, and picking the common case is closer to what the
 * viewer shows than picking the maximum.
 *
 * These are ESTIMATES. They change what a train looks like, never where it is:
 * position comes from the timetable and is unaffected by getting a car count
 * wrong. See docs/data-sources.md if a real source ever turns up.
 */

export interface Consist {
  /** Carriages per train. */
  cars: number;
  /** Carriage body length, metres. */
  carLengthM: number;
  /** Body width, metres. */
  widthM: number;
  /** Body height above rail, metres. */
  heightM: number;
}

/** Standard Japanese commuter stock: 20 m bodies, four doors a side. */
const COMMUTER: Consist = {
  cars: 8,
  carLengthM: 20,
  widthM: 2.9,
  heightM: 3.6,
};

/** Gap between carriage bodies, metres — couplers plus gangway. */
export const CAR_GAP_M = 0.9;

interface Rule {
  /** Matched against the railway id and its label, in order. */
  match: RegExp;
  consist: Partial<Consist>;
}

const RULES: Rule[] = [
  // Toei — the six lines we hold published timetables for.
  {
    match: /Toei\.Oedo|大江戸/,
    consist: {cars: 8, carLengthM: 16.5, widthM: 2.5, heightM: 3.1},
  },
  {match: /Toei\.Shinjuku|新宿線/, consist: {cars: 10, carLengthM: 20}},
  {match: /Toei\.Mita|三田線/, consist: {cars: 6, carLengthM: 20}},
  {match: /Toei\.Asakusa|浅草線/, consist: {cars: 8, carLengthM: 18}},
  {
    match: /Toei\.Arakawa|荒川線|さくらトラム/,
    consist: {cars: 1, carLengthM: 13, widthM: 2.3, heightM: 3.2},
  },
  {
    match: /NipporiToneri|日暮里・舎人/,
    consist: {cars: 5, carLengthM: 9, widthM: 2.4, heightM: 3.1},
  },

  // Other rubber-tyred or light systems, which are visibly smaller.
  {
    match: /ゆりかもめ|新交通|ライナー|モノレール/,
    consist: {cars: 6, carLengthM: 9, widthM: 2.6, heightM: 3.2},
  },
  {
    match: /ディズニーリゾートライン/,
    consist: {cars: 6, carLengthM: 13, widthM: 2.9, heightM: 3.4},
  },

  // Subways that run shorter formations than the commuter default.
  {match: /丸ノ内線/, consist: {cars: 6, carLengthM: 18}},
  {match: /銀座線/, consist: {cars: 6, carLengthM: 16}},
  {match: /南北線|七号線/, consist: {cars: 6, carLengthM: 20}},

  // Long-distance and high-capacity.
  {
    match: /新幹線/,
    consist: {cars: 16, carLengthM: 25, widthM: 3.4, heightM: 4.0},
  },
  {match: /山手線/, consist: {cars: 11, carLengthM: 20}},
  {
    match: /東海道線|横須賀線|総武快速|湘南新宿/,
    consist: {cars: 15, carLengthM: 20},
  },
];

export function consistFor(railwayId: string, label: string): Consist {
  const haystack = `${railwayId} ${label}`;
  for (const rule of RULES) {
    if (rule.match.test(haystack)) return {...COMMUTER, ...rule.consist};
  }
  return COMMUTER;
}

/**
 * Signed offset from the train's reported position to the centre of car `index`,
 * measured along the direction of travel. Positive is towards the front, index 0
 * is the leading car.
 *
 * The formation is centred on the reported position rather than hung behind it:
 * a five-car train sits at -2, -1, 0, +1, +2 car pitches. A timetable gives one
 * position per train and says nothing about which end of the formation it
 * describes, so the centre is the only unbiased reading — and it is the one that
 * makes two trains stopped at the same platform line up body-for-body instead of
 * being offset by a whole train length.
 */
export function carOffsetM(consist: Consist, index: number): number {
  const pitch = consist.carLengthM + CAR_GAP_M;
  return ((consist.cars - 1) / 2 - index) * pitch;
}

/** Total length of the formation, metres. */
export function trainLengthM(consist: Consist): number {
  return consist.cars * consist.carLengthM + (consist.cars - 1) * CAR_GAP_M;
}
