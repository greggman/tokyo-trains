/**
 * The service-day clock.
 *
 * Rail days do not start at midnight. A train departing at 00:30 on Saturday runs
 * on Friday's timetable, so every time in this project is "seconds since the
 * 03:00 service-day start" and every date is the service day, not the calendar
 * day. Converting at the edges keeps that ambiguity out of everything else.
 */

export const SERVICE_DAY_START_SEC = 3 * 3600;
export const DAY_SEC = 86400;

export type CalendarKind =
  | 'Weekday'
  | 'Saturday'
  | 'Holiday'
  | 'SaturdayHoliday';

/**
 * Japanese public holidays, from 内閣府 syukujitsu.csv. Vendored as a compact
 * table because it changes about once a year and a network fetch for it would be
 * absurd. Format: 'MM-DD' for fixed dates, 'YYYY-MM-DD' for the movable ones and
 * equinoxes, which cannot be derived from a rule.
 */
const FIXED_HOLIDAYS = new Set([
  '01-01', // 元日
  '02-11', // 建国記念の日
  '02-23', // 天皇誕生日
  '04-29', // 昭和の日
  '05-03', // 憲法記念日
  '05-04', // みどりの日
  '05-05', // こどもの日
  '08-11', // 山の日
  '11-03', // 文化の日
  '11-23', // 勤労感謝の日
]);

/**
 * Happy-Monday holidays: [month, nth Monday].
 */
const NTH_MONDAY_HOLIDAYS: Array<[number, number]> = [
  [1, 2], // 成人の日
  [7, 3], // 海の日
  [9, 3], // 敬老の日
  [10, 2], // スポーツの日
];

/** Equinoxes drift, so they are approximated by the standard formula. */
function isEquinox(year: number, month: number, day: number): boolean {
  if (month === 3) {
    return (
      day ===
      Math.floor(
        20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4),
      )
    );
  }
  if (month === 9) {
    return (
      day ===
      Math.floor(
        23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4),
      )
    );
  }
  return false;
}

export function isJapaneseHoliday(date: Date): boolean {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();

  const key = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (FIXED_HOLIDAYS.has(key)) return true;
  if (isEquinox(year, month, day)) return true;

  if (date.getDay() === 1) {
    const nth = Math.ceil(day / 7);
    if (NTH_MONDAY_HOLIDAYS.some(([m, n]) => m === month && n === nth))
      return true;
  }

  // 振替休日: a Monday following a Sunday holiday.
  if (date.getDay() === 1) {
    const prev = new Date(date);
    prev.setDate(day - 1);
    const pk = `${String(prev.getMonth() + 1).padStart(2, '0')}-${String(prev.getDate()).padStart(2, '0')}`;
    if (
      FIXED_HOLIDAYS.has(pk) ||
      isEquinox(prev.getFullYear(), prev.getMonth() + 1, prev.getDate())
    ) {
      return true;
    }
  }

  return false;
}

export interface ServiceMoment {
  /** The service day this instant belongs to (may be yesterday, before 03:00). */
  day: Date;
  /** Seconds since 03:00 on that service day, 0..86399. */
  sec: number;
}

/** Split a wall-clock instant into its service day and offset. */
export function toServiceMoment(when: Date): ServiceMoment {
  // Milliseconds matter: `pose()` is continuous in t, so truncating to whole
  // seconds here is what makes live trains visibly step once a second rather
  // than glide. Nothing downstream needs to interpolate — it just needs a
  // continuous clock.
  const secOfDay =
    when.getHours() * 3600 +
    when.getMinutes() * 60 +
    when.getSeconds() +
    when.getMilliseconds() / 1000;
  const day = new Date(when);
  day.setHours(0, 0, 0, 0);

  let sec = secOfDay - SERVICE_DAY_START_SEC;
  if (sec < 0) {
    sec += DAY_SEC;
    day.setDate(day.getDate() - 1);
  }
  return {day, sec};
}

/**
 * Which ODPT calendar a service day uses. Operators disagree on granularity —
 * Arakawa publishes Weekday/Saturday/Holiday separately while Asakusa uses
 * Weekday/SaturdayHoliday — so this returns the candidates in preference order
 * and the caller picks the first its railway actually publishes.
 */
export function calendarCandidates(day: Date): CalendarKind[] {
  const dow = day.getDay();
  const holiday = isJapaneseHoliday(day);

  if (dow === 0 || holiday) return ['Holiday', 'SaturdayHoliday'];
  if (dow === 6) return ['Saturday', 'SaturdayHoliday'];
  return ['Weekday'];
}

/** Wall-clock hour (0-23) for a service-day offset. */
export function serviceHour(sec: number): number {
  return Math.floor(
    ((((sec + SERVICE_DAY_START_SEC) % DAY_SEC) + DAY_SEC) % DAY_SEC) / 3600,
  );
}

/**
 * The hours when almost nothing runs. Between roughly 00:30 and 05:00 the network
 * is genuinely near-empty, which looks identical to a broken viewer unless the
 * clock says otherwise — hence the flashing readout and the skip-ahead button.
 */
export function isQuietHour(sec: number): boolean {
  const hour = serviceHour(sec);
  return hour >= 0 && hour < 5;
}

/**
 * Service-day offset of the next 06:00, which is when service is properly under
 * way everywhere. 06:00 is offset 10800 from the 03:00 service-day start, so any
 * time past that belongs to the following service day.
 */
export function nextMorning(sec: number): {sec: number; advanceDay: boolean} {
  const target = 6 * 3600 - SERVICE_DAY_START_SEC;
  return sec < target
    ? {sec: target, advanceDay: false}
    : {sec: target, advanceDay: true};
}

export function formatServiceTime(sec: number): string {
  const abs = (sec + SERVICE_DAY_START_SEC) % DAY_SEC;
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = Math.floor(abs % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

export function formatServiceDay(day: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())} ${days[day.getDay()]}`;
}
