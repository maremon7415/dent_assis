/**
 * Turning what a caller says into a clinic-local date, without guessing. The agent is told to send
 * "YYYY-MM-DD"; "today" and "tomorrow" are unambiguous; a weekday name is resolved to the coming one;
 * "next Friday" means different days to different people, so it is never resolved: the tool returns
 * both candidates and the agent must ask which one.
 */
import {
  addDaysToLocalDate,
  DATE_RE,
  parseLocalDate,
  todayInClinic,
  weekdayOfLocalDate,
} from "../time";

const WEEKDAY_NAMES = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

export type DateResolution =
  | { ok: true; date: string }
  | {
      ok: false;
      reason: "AMBIGUOUS";
      /** Clinic-local dates the caller may mean; ask them to pick one. */
      candidates: string[];
    }
  | { ok: false; reason: "UNRECOGNISED" | "INVALID_DATE" };

function nextWeekday(from: string, weekday: number, includeToday: boolean) {
  let d = includeToday ? from : addDaysToLocalDate(from, 1);
  while (weekdayOfLocalDate(d) !== weekday) d = addDaysToLocalDate(d, 1);
  return d;
}

export function resolveCallerDate(
  input: unknown,
  now: Date,
  timeZone: string,
): DateResolution {
  if (typeof input !== "string") return { ok: false, reason: "UNRECOGNISED" };
  const raw = input.trim().toLowerCase().replace(/\s+/g, " ");
  if (DATE_RE.test(raw)) {
    return parseLocalDate(raw)
      ? { ok: true, date: raw }
      : { ok: false, reason: "INVALID_DATE" };
  }
  const today = todayInClinic(now, timeZone);
  if (raw === "today") return { ok: true, date: today };
  if (raw === "tomorrow")
    return { ok: true, date: addDaysToLocalDate(today, 1) };

  const m = /^(this |coming |this coming |next )?([a-z]+)$/.exec(raw);
  const weekday = m ? WEEKDAY_NAMES.indexOf(m[2]) : -1;
  if (!m || weekday < 0) return { ok: false, reason: "UNRECOGNISED" };
  const qualifier = (m[1] ?? "").trim();
  const isToday = weekdayOfLocalDate(today) === weekday;

  if (qualifier === "next") {
    // "next Friday": the coming Friday for some callers, the one after for others.
    const coming = nextWeekday(today, weekday, false);
    return {
      ok: false,
      reason: "AMBIGUOUS",
      candidates: [coming, addDaysToLocalDate(coming, 7)],
    };
  }
  if (isToday && qualifier === "") {
    // "Friday" said on a Friday: today, or a week from today.
    return {
      ok: false,
      reason: "AMBIGUOUS",
      candidates: [today, addDaysToLocalDate(today, 7)],
    };
  }
  return { ok: true, date: nextWeekday(today, weekday, isToday) };
}
