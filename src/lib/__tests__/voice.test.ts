/** Pure parts of voice booking: patient token, caller dates, read-back sentence, buffers. */
import { describe, expect, it } from "vitest";
import { computeAvailableSlots } from "../availability";
import { localToUtc } from "../time";
import { resolveCallerDate } from "../voice/dates";
import { spokenTime } from "../voice/speech";
import {
  isVapiRequest,
  signPatientToken,
  verifyPatientToken,
} from "../voice/token";
import { normalisePhone } from "../voice/tools";

const SECRET = "unit-test-secret-0123456789";
const NOW = new Date("2026-03-02T04:00:00Z");

describe("patient token", () => {
  const userId = "cmabc123def456ghi789";
  it("round-trips for the patient it was issued to", () => {
    const t = signPatientToken(userId, NOW, SECRET) as string;
    expect(verifyPatientToken(t, NOW, SECRET)).toBe(userId);
  });
  it("rejects another secret, a changed user id, expiry and no secret", () => {
    const t = signPatientToken(userId, NOW, SECRET) as string;
    expect(verifyPatientToken(t, NOW, "another-secret-0123456789")).toBeNull();
    expect(
      verifyPatientToken(
        t.replace(userId, "cmzzz123def456ghi789"),
        NOW,
        SECRET,
      ),
    ).toBeNull();
    expect(
      verifyPatientToken(t, new Date(NOW.getTime() + 3 * 36e5), SECRET),
    ).toBeNull();
    expect(signPatientToken(userId, NOW, null)).toBeNull();
    expect(verifyPatientToken(t, NOW, null)).toBeNull();
  });
  it("checks Vapi's header and stays closed without a configured secret", () => {
    expect(isVapiRequest(SECRET, SECRET)).toBe(true);
    expect(isVapiRequest("nope", SECRET)).toBe(false);
    expect(isVapiRequest(null, SECRET)).toBe(false);
    expect(isVapiRequest("", null)).toBe(false);
  });
});

describe("caller dates (clinic Asia/Dhaka, today Monday 2026-03-02)", () => {
  const r = (s: unknown) => resolveCallerDate(s, NOW, "Asia/Dhaka");
  it.each([
    ["2026-03-10", "2026-03-10"],
    ["today", "2026-03-02"],
    ["Tomorrow", "2026-03-03"],
    ["friday", "2026-03-06"],
    ["this Friday", "2026-03-06"],
    ["coming sunday", "2026-03-08"],
    ["this monday", "2026-03-02"],
  ])("%s -> %s", (input, date) => expect(r(input)).toEqual({ ok: true, date }));
  it("'next X' and a bare weekday equal to today are ambiguous", () => {
    expect(r("next friday")).toEqual({
      ok: false,
      reason: "AMBIGUOUS",
      candidates: ["2026-03-06", "2026-03-13"],
    });
    expect(r("Monday")).toEqual({
      ok: false,
      reason: "AMBIGUOUS",
      candidates: ["2026-03-02", "2026-03-09"],
    });
  });
  it("rejects what it can't read", () => {
    expect(r("2026-02-30")).toEqual({ ok: false, reason: "INVALID_DATE" });
    for (const x of ["soon", "the 5th", "", 42, null])
      expect(r(x).ok).toBe(false);
  });
});

describe("read-back sentence", () => {
  it("is the clinic's wall clock for the stored instant, plus the caller's when different", () => {
    const at = new Date("2026-03-06T14:00:00Z");
    const s = spokenTime(at, "Asia/Dhaka", "America/New_York");
    expect(s.say).toBe(
      "Friday, March 6, 2026 at 9:00 AM (clinic time), which is 8:00 PM your time",
    );
    expect(
      localToUtc(s.clinicDate, s.clinicTime, "America/New_York")?.toISOString(),
    ).toBe(at.toISOString());
    expect(
      spokenTime(at, "America/Toronto", "America/New_York").say,
    ).not.toContain("your time");
    expect(spokenTime(at, "Not/AZone", "America/New_York").say).not.toContain(
      "your time",
    );
  });
});

describe("phone numbers", () => {
  it.each([
    ["+880 1711-000000", "+8801711000000"],
    ["(555) 010-2040", "5550102040"],
    ["12", null],
    ["call me", null],
    [undefined, null],
  ])("%s -> %s", (input, out) => expect(normalisePhone(input)).toBe(out));
});

describe("buffers", () => {
  const base = {
    timeZone: "UTC",
    slotMinutes: 30,
    minNoticeHours: 0,
    bookingWindowDays: 30,
    date: "2026-03-03",
    durationMinutes: 30,
    schedules: [{ weekday: 2, startTime: "09:00", endTime: "12:00" }],
    timeOff: [],
    busy: [
      {
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T10:30:00Z"),
      },
    ],
    now: NOW,
  };
  const times = (bufferMinutes: number) =>
    computeAvailableSlots({ ...base, bufferMinutes }).map((s) => s.time);
  it("no buffer: back to back around a booked visit", () => {
    expect(times(0)).toEqual(["09:00", "09:30", "10:30", "11:00", "11:30"]);
  });
  it("15-minute buffer: the touching slots go, the rest stay", () => {
    expect(times(15)).toEqual(["09:00", "11:00", "11:30"]);
  });
  it("time off is not padded", () => {
    const r = computeAvailableSlots({
      ...base,
      bufferMinutes: 15,
      busy: [],
      timeOff: [
        {
          startsAt: new Date("2026-03-03T10:00:00Z"),
          endsAt: new Date("2026-03-03T10:30:00Z"),
        },
      ],
    }).map((s) => s.time);
    expect(r).toEqual(["09:00", "09:30", "10:30", "11:00", "11:30"]);
  });
});
