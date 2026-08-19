import { JetyError } from "../util/errors.js";

interface CronField { values: Set<number>; wildcard: boolean }
export interface ParsedCron { minute: CronField; hour: CronField; dayOfMonth: CronField; month: CronField; dayOfWeek: CronField; expression: string }

const monthNames: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const dayNames: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function parseNumber(input: string, minimum: number, maximum: number, aliases: Record<string, number>, normalize?: (value: number) => number): number {
  const lower = input.toLowerCase();
  const raw = aliases[lower] ?? (/^\d+$/.test(lower) ? Number(lower) : Number.NaN);
  const value = normalize ? normalize(raw) : raw;
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new JetyError("INVALID_CRON", `Cron value out of range: ${input} (${minimum}-${maximum})`, { status: 400 });
  return value;
}

function parseField(input: string, minimum: number, maximum: number, aliases: Record<string, number> = {}, normalize?: (value: number) => number): CronField {
  const values = new Set<number>();
  const wildcard = input === "*";
  for (const segment of input.split(",")) {
    if (!segment) throw new JetyError("INVALID_CRON", `Empty cron segment in ${input}`, { status: 400 });
    const [base, stepText] = segment.split("/", 2);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new JetyError("INVALID_CRON", `Invalid cron step: ${stepText}`, { status: 400 });
    let start: number; let end: number;
    if (base === "*") { start = minimum; end = maximum; }
    else if (base?.includes("-")) {
      const [left, right] = base.split("-", 2);
      start = parseNumber(left!, minimum, maximum, aliases, normalize); end = parseNumber(right!, minimum, maximum, aliases, normalize);
      if (start > end) throw new JetyError("INVALID_CRON", `Descending cron ranges are not supported: ${base}`, { status: 400 });
    } else {
      start = parseNumber(base ?? "", minimum, maximum, aliases, normalize); end = stepText === undefined ? start : maximum;
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return { values, wildcard };
}

export function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new JetyError("INVALID_CRON", "Cron expressions must contain five fields: minute hour day-of-month month day-of-week", { status: 400 });
  return {
    minute: parseField(parts[0]!, 0, 59),
    hour: parseField(parts[1]!, 0, 23),
    dayOfMonth: parseField(parts[2]!, 1, 31),
    month: parseField(parts[3]!, 1, 12, monthNames),
    dayOfWeek: parseField(parts[4]!, 0, 6, dayNames, (value) => value === 7 ? 0 : value),
    expression,
  };
}

export function cronMatches(cron: ParsedCron, date: Date): boolean {
  if (!cron.minute.values.has(date.getUTCMinutes()) || !cron.hour.values.has(date.getUTCHours()) || !cron.month.values.has(date.getUTCMonth() + 1)) return false;
  const dom = cron.dayOfMonth.values.has(date.getUTCDate());
  const dow = cron.dayOfWeek.values.has(date.getUTCDay());
  const day = cron.dayOfMonth.wildcard && cron.dayOfWeek.wildcard
    ? true
    : cron.dayOfMonth.wildcard
      ? dow
      : cron.dayOfWeek.wildcard
        ? dom
        : dom || dow;
  return day;
}

export function nextCronOccurrence(expression: string | ParsedCron, after: Date): Date {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const candidate = new Date(after.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  const maximum = 5 * 366 * 24 * 60;
  for (let index = 0; index < maximum; index += 1) {
    if (cronMatches(cron, candidate)) return candidate;
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  }
  throw new JetyError("CRON_NO_OCCURRENCE", `No cron occurrence found within five years: ${cron.expression}`, { status: 400 });
}
