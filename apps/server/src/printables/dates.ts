// Calendar dates as the printables show them ("November 18, 2026"), and
// reading back the dates people type into their options.

export interface CalendarDate {
  year: number;
  /** 1 to 12 */
  month: number;
  day: number;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function today(timezone: string, now = new Date()): CalendarDate {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(now);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: part('year'), month: part('month'), day: part('day') };
}

/** "November 18, 2026" */
export function longDate(d: CalendarDate): string {
  return `${MONTHS[d.month - 1]} ${d.day}, ${d.year}`;
}

/** "Wednesday, November 18, 2026" */
export function longDateWithWeekday(d: CalendarDate): string {
  return `${WEEKDAYS[new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay()]}, ${longDate(d)}`;
}

/** 1 for January 1st */
export function dayOfYear(d: CalendarDate): number {
  return Math.round((Date.UTC(d.year, d.month - 1, d.day) - Date.UTC(d.year, 0, 1)) / 86400000) + 1;
}

function valid(year: number, month: number, day: number): CalendarDate | undefined {
  const t = new Date(Date.UTC(year, month - 1, day));
  return t.getUTCFullYear() === year && t.getUTCMonth() === month - 1 && t.getUTCDate() === day
    ? { year, month, day } : undefined;
}

/**
 * A date as typed: "November 18, 2026", "Nov 18 2026", "18 November 2026",
 * "2026-11-18", "11/18/2026", or "today". Undefined if it isn't one.
 */
export function parseDate(text: string, timezone: string): CalendarDate | undefined {
  const s = text.trim().replace(/\s+/g, ' ');
  if (s === '' || /^(today|now)$/i.test(s)) return today(timezone);
  const month = (name: string): number => {
    const n = name.toLowerCase().replace(/\.$/, '');
    if (n.length < 3) return 0;
    return MONTHS.findIndex((m) => m.toLowerCase().startsWith(n) && (n.length === 3 || m.toLowerCase() === n)) + 1;
  };
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return valid(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return valid(Number(m[3]), Number(m[1]), Number(m[2]));
  m = /^(?:[a-z]+,? )?([a-z.]+) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/i.exec(s);
  if (m && month(m[1]!)) return valid(Number(m[3]), month(m[1]!), Number(m[2]));
  m = /^(\d{1,2}) ([a-z.]+),? (\d{4})$/i.exec(s);
  if (m && month(m[2]!)) return valid(Number(m[3]), month(m[2]!), Number(m[1]));
  return undefined;
}
