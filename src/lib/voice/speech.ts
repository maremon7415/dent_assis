/**
 * What the voice agent reads back. Built only from a stored instant (the appointment row's startsAt, or
 * a slot computed by the same code that books it), always in the clinic's timezone, so the sentence and
 * the calendar can never disagree. A caller in another timezone also hears their own local time.
 */
import {
  clinicTimeZone,
  formatClinicDate,
  formatClinicTime,
  isValidTimeZone,
  toLocalDate,
  toLocalTime,
} from "../time";

export interface SpokenTime {
  /** UTC instant, as stored. */
  startsAt: string;
  /** Clinic-local "YYYY-MM-DD" and "HH:mm". */
  clinicDate: string;
  clinicTime: string;
  timeZone: string;
  /** "Monday, March 9, 2026 at 2:30 PM (clinic time)", plus the caller's time when it differs. */
  say: string;
}

export function spokenTime(
  startsAt: Date,
  callerTimeZone?: string | null,
  timeZone: string = clinicTimeZone(),
): SpokenTime {
  const clinicDate = toLocalDate(startsAt, timeZone);
  const clinicTime = toLocalTime(startsAt, timeZone);
  let say = `${formatClinicDate(startsAt, timeZone)} at ${formatClinicTime(startsAt, timeZone)} (clinic time)`;
  if (
    callerTimeZone &&
    callerTimeZone !== timeZone &&
    isValidTimeZone(callerTimeZone)
  ) {
    const callerDate = toLocalDate(startsAt, callerTimeZone);
    const callerTime = toLocalTime(startsAt, callerTimeZone);
    if (callerDate !== clinicDate || callerTime !== clinicTime) {
      const day =
        callerDate === clinicDate
          ? ""
          : ` on ${formatClinicDate(startsAt, callerTimeZone).replace(/, \d{4}$/, "")}`;
      say += `, which is ${formatClinicTime(startsAt, callerTimeZone)}${day} your time`;
    }
  }
  return {
    startsAt: startsAt.toISOString(),
    clinicDate,
    clinicTime,
    timeZone,
    say,
  };
}

/** A clinic-local date on its own, e.g. "Friday, December 4, 2026". */
export function spokenDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(Date.UTC(y, m - 1, d, 12)));
}
