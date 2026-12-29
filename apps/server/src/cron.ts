const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
const MAX_SEARCH_MINUTES = 366 * 2 * 24 * 60;
const MINUTE = 60_000;

type Parts = { minute: number; hour: number; day: number; month: number; weekday: number };

export class CronError extends Error {}

function parseField(field: string, low: number, high: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new CronError("That schedule isn't valid.");
    const [start, end] = match[1] === "*" ? [low, high] : (match[1] as string).split("-").map(Number);
    const first = start as number;
    const last = end ?? (match[2] ? high : first);
    const step = Number(match[2] ?? 1);
    if (first < low || last > high || first > last || step < 1) throw new CronError("That schedule isn't valid.");
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}

/** Standard five-field cron, evaluated as wall-clock time in the given zone. */
export class Cron {
  private readonly fields: Set<number>[];
  private readonly dayRestricted: boolean;
  private readonly weekdayRestricted: boolean;

  constructor(expression: string) {
    const parts = expression.trim().split(/\s+/);
    if (parts.length !== 5) throw new CronError("A schedule needs five fields, such as 0 9 * * 1-5.");
    this.fields = parts.map((part, index) => {
      const [low, high] = FIELDS[index] as readonly [number, number];
      return parseField(part, low, high);
    });
    const weekdays = this.fields[4] as Set<number>;
    if (weekdays.delete(7)) weekdays.add(0);
    this.dayRestricted = !(parts[2] as string).startsWith("*");
    this.weekdayRestricted = !(parts[4] as string).startsWith("*");
  }

  private dayMatches({ day, month, weekday }: Parts): boolean {
    if (!(this.fields[3] as Set<number>).has(month)) return false;
    const onDay = (this.fields[2] as Set<number>).has(day);
    const onWeekday = (this.fields[4] as Set<number>).has(weekday);
    // Standard cron: if both are restricted, either one matches.
    if (this.dayRestricted && this.weekdayRestricted) return onDay || onWeekday;
    return onDay && onWeekday;
  }

  /** The first matching minute after `after`, or null if none falls within two years. */
  next(after: number, timeZone: string): number | null {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short",
    });
    const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const read = (time: number): Parts => {
      const parts = Object.fromEntries(format.formatToParts(time).map((part) => [part.type, part.value]));
      return {
        minute: Number(parts.minute), hour: Number(parts.hour), day: Number(parts.day),
        month: Number(parts.month), weekday: WEEKDAYS.indexOf(parts.weekday as string),
      };
    };

    let time = Math.floor(after / MINUTE) * MINUTE + MINUTE;
    const limit = time + MAX_SEARCH_MINUTES * MINUTE;
    while (time < limit) {
      const parts = read(time);
      if (!this.dayMatches(parts) || !(this.fields[1] as Set<number>).has(parts.hour)) {
        // Skip to the top of the next hour. This always advances by at least one
        // minute (the old jump added 0 at :00/:30 and could spin forever).
        time += MINUTE * (60 - parts.minute);
        continue;
      }
      if ((this.fields[0] as Set<number>).has(parts.minute)) return time;
      time += MINUTE;
    }
    return null;
  }
}

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

