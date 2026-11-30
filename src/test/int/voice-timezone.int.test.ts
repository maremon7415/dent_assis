/**
 * Time zones: what the agent reads back must equal the stored event time, for a caller in another
 * zone, across both DST changes, and for slots either side of midnight.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Clinic,
  callTool,
  loadClinic,
  makeDoctor,
  makePatient,
  makeService,
  type ParsedResult,
  wipe,
} from "./harness";

vi.mock("@/lib/email", () => ({
  sendBookingEmails: vi.fn(async () => {}),
  sendRescheduleEmails: vi.fn(async () => {}),
  sendCancellationEmail: vi.fn(async () => {}),
}));

/** The stored row, the read-back sentence and the clinic-local fields all describe one instant. */
async function expectReadBackMatchesStored(c: Clinic, r: ParsedResult) {
  expect(r.ok, r.say).toBe(true);
  const row = await c.db.appointment.findUniqueOrThrow({
    where: { id: r.appointmentId },
  });
  const tz = c.time.clinicTimeZone();
  expect(r.startsAt).toBe(row.startsAt?.toISOString());
  expect(
    c.time
      .localToUtc(r.clinicDate as string, r.clinicTime as string, tz)
      ?.toISOString(),
  ).toBe(row.startsAt?.toISOString());
  // legacy columns used by older screens agree too
  expect(row.time).toBe(r.clinicTime);
  expect(row.date.toISOString().slice(0, 10)).toBe(r.clinicDate);
  const spokenClinic = `${c.time.formatClinicDate(row.startsAt as Date, tz)} at ${c.time.formatClinicTime(row.startsAt as Date, tz)} (clinic time)`;
  expect(r.say).toContain(spokenClinic);
  return row;
}

describe("clinic in New York, caller in Dhaka", () => {
  let c: Clinic;
  let night: Awaited<ReturnType<typeof makeDoctor>>;
  const NOW = new Date("2026-03-02T15:00:00Z"); // Mon 10:00 EST
  const opts = { now: NOW, callerTimeZone: "Asia/Dhaka" };

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "America/New_York" });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    await makeDoctor(c.db, { name: "Dr. Day Shift", services: [svc] });
    night = await makeDoctor(c.db, {
      name: "Dr. Night Owl",
      services: [svc],
      windows: [
        { startTime: "00:00", endTime: "04:00" },
        { startTime: "22:00", endTime: "24:00" },
      ],
    });
  });

  const book = async (doctor: string, date: string, time: string, o = opts) => {
    const p = await makePatient(c.db);
    return callTool(
      c,
      p.id,
      "book_appointment",
      {
        dentist: doctor,
        service: "Check-up",
        date,
        time,
        patientName: "Rahim Uddin",
        patientPhone: "+880 1711 000000",
      },
      o,
    );
  };

  it("before DST (EST): 9:00 AM clinic is 14:00 UTC and 8:00 PM in Dhaka", async () => {
    const r = await book("Day Shift", "2026-03-06", "09:00");
    const row = await expectReadBackMatchesStored(c, r);
    expect(row.startsAt?.toISOString()).toBe("2026-03-06T14:00:00.000Z");
    expect(r.say).toBe(
      "You're booked: Check-up with Dr. Day Shift on Friday, March 6, 2026 at 9:00 AM (clinic time), which is 8:00 PM your time.",
    );
  });

  it("after DST (EDT): 9:00 AM clinic is 13:00 UTC and 7:00 PM in Dhaka", async () => {
    const r = await book("Day Shift", "2026-03-09", "09:00");
    const row = await expectReadBackMatchesStored(c, r);
    expect(row.startsAt?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
    expect(r.say).toContain("which is 7:00 PM your time");
  });

  it("spring-forward night: 02:00 and 02:30 do not exist, are never offered and cannot be booked", async () => {
    const p = await makePatient(c.db);
    const avail = await callTool(
      c,
      p.id,
      "check_availability",
      { dentist: "Night Owl", date: "2026-03-08" },
      { ...opts },
    );
    expect(avail.ok).toBe(true);
    const all = await c.booking.getSlotsForDay(
      c.db,
      { doctorId: night.id, date: "2026-03-08" },
      NOW,
    );
    const times = all.map((s) => s.time);
    expect(times).not.toContain("02:00");
    expect(times).not.toContain("02:30");
    expect(times).toEqual(
      expect.arrayContaining([
        "00:00",
        "01:30",
        "03:00",
        "03:30",
        "22:00",
        "23:30",
      ]),
    );
    // 01:30 EST then 03:00 EDT: the gap is one real half hour, not 90 minutes of slots
    const s0130 = all.find((s) => s.time === "01:30");
    const s0300 = all.find((s) => s.time === "03:00");
    expect(Number(s0300?.startsAt) - Number(s0130?.startsAt)).toBe(30 * 60_000);

    const r = await book("Night Owl", "2026-03-08", "02:30");
    expect(r.ok).toBe(false);
    expect(r.code).toBe("INVALID_TIME");
    expect(
      await c.db.appointment.count({
        where: { doctorId: night.id, time: "02:30" },
      }),
    ).toBe(0);
  });

  it("fall-back night: the repeated 1:30 AM is offered once and stored as the first one", async () => {
    const now = new Date("2026-10-26T15:00:00Z");
    const r = await book("Night Owl", "2026-11-01", "01:30", {
      now,
      callerTimeZone: "Asia/Dhaka",
    });
    const row = await expectReadBackMatchesStored(c, r);
    expect(row.startsAt?.toISOString()).toBe("2026-11-01T05:30:00.000Z"); // 01:30 EDT
    const again = await book("Night Owl", "2026-11-01", "01:30", {
      now,
      callerTimeZone: "Asia/Dhaka",
    });
    expect(again.ok).toBe(false);
  });

  it("11:30 PM clinic time is the next calendar day in Dhaka and is said so", async () => {
    const r = await book("Night Owl", "2026-03-05", "23:30");
    const row = await expectReadBackMatchesStored(c, r);
    expect(row.startsAt?.toISOString()).toBe("2026-03-06T04:30:00.000Z");
    expect(r.clinicDate).toBe("2026-03-05");
    expect(r.say).toContain(
      "Thursday, March 5, 2026 at 11:30 PM (clinic time)",
    );
    expect(r.say).toContain("10:30 AM on Friday, March 6 your time");
  });

  it("back-to-back across midnight: 23:30 and 00:00 the next day both book, no overlap", async () => {
    const a = await book("Night Owl", "2026-03-11", "23:30");
    const b = await book("Night Owl", "2026-03-12", "00:00");
    const ra = await expectReadBackMatchesStored(c, a);
    const rb = await expectReadBackMatchesStored(c, b);
    expect(ra.endsAt?.getTime()).toBe(rb.startsAt?.getTime());
  });

  it("an appointment just before midnight blocks the slot it overlaps after midnight", async () => {
    // a 60-minute visit at 23:30 cannot be offered: it would run past the 24:00 window end
    const svc60 = await makeService(c.db, 60, "Long visit");
    await c.db.doctor.update({
      where: { id: night.id },
      data: { services: { connect: { id: svc60.id } } },
    });
    const slots = await c.booking.getSlotsForDay(
      c.db,
      { doctorId: night.id, date: "2026-03-13", serviceId: svc60.id },
      NOW,
    );
    expect(slots.map((s) => s.time)).not.toContain("23:30");
    expect(slots.map((s) => s.time)).toContain("23:00");
  });

  it("the caller's zone never changes what is stored", async () => {
    const callers = [
      "Asia/Dhaka",
      "America/Los_Angeles",
      "Europe/London",
      undefined,
    ];
    const stored = new Set<string>();
    for (const [i, callerTimeZone] of callers.entries()) {
      const r = await book("Day Shift", "2026-03-16", `1${i}:00`, {
        now: NOW,
        callerTimeZone,
      } as typeof opts);
      const row = await expectReadBackMatchesStored(c, r);
      stored.add(`${row.time}=${row.startsAt?.toISOString()}`);
      if (!callerTimeZone) expect(r.say).not.toContain("your time");
    }
    expect([...stored]).toEqual([
      "10:00=2026-03-16T14:00:00.000Z",
      "11:00=2026-03-16T15:00:00.000Z",
      "12:00=2026-03-16T16:00:00.000Z",
      "13:00=2026-03-16T17:00:00.000Z",
    ]);
  });
});

describe("clinic in Dhaka (no DST), caller in Los Angeles across their DST change", () => {
  let c: Clinic;
  const NOW = new Date("2026-03-02T04:00:00Z"); // 10:00 in Dhaka

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "Asia/Dhaka" });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    await makeDoctor(c.db, { name: "Dr. Farhana Akter", services: [svc] });
  });

  it.each([
    [
      "2026-03-06",
      "2026-03-06T03:00:00.000Z",
      "7:00 PM on Thursday, March 5 your time",
    ], // PST
    [
      "2026-03-10",
      "2026-03-10T03:00:00.000Z",
      "8:00 PM on Monday, March 9 your time",
    ], // PDT
  ])("9:00 AM on %s in Dhaka", async (date, utc, callerPart) => {
    const p = await makePatient(c.db);
    const r = await callTool(
      c,
      p.id,
      "book_appointment",
      {
        dentist: "Farhana",
        date,
        time: "09:00",
        patientName: "Ayesha Khan",
        patientPhone: "01711-000000",
      },
      { now: NOW, callerTimeZone: "America/Los_Angeles" },
    );
    const row = await expectReadBackMatchesStored(c, r);
    expect(row.startsAt?.toISOString()).toBe(utc);
    expect(r.say).toContain(callerPart);
  });

  it("'today' and 'tomorrow' are the clinic's days, not the server's or the caller's", async () => {
    // 2026-03-01T20:00Z: still Sunday in Los Angeles and UTC, already Monday 02:00 in Dhaka
    const now = new Date("2026-03-01T20:00:00Z");
    const p = await makePatient(c.db);
    const r = await callTool(
      c,
      p.id,
      "check_availability",
      { dentist: "Farhana", date: "tomorrow" },
      { now, callerTimeZone: "America/Los_Angeles" },
    );
    expect(r.ok).toBe(true);
    expect(r.date).toBe("2026-03-03");
  });
});
