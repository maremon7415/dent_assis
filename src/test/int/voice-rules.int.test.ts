/**
 * Clinic rules and bad input through the voice tools: hours, holidays (time off), past times and
 * minimum notice, the booking window, slot length and buffers, unclear dates, missing details, a slot
 * that disappears between offer and confirm, and calls that are not from Vapi or not for a patient.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activeFor,
  type Clinic,
  callTool,
  loadClinic,
  makeDoctor,
  makePatient,
  makeService,
  VAPI_SECRET,
  vapiMessage,
  wipe,
} from "./harness";

vi.mock("@/lib/email", () => ({
  sendBookingEmails: vi.fn(async () => {}),
  sendRescheduleEmails: vi.fn(async () => {}),
  sendCancellationEmail: vi.fn(async () => {}),
}));

// Monday 2 March 2026, 10:00 in Dhaka
const NOW = new Date("2026-03-02T04:00:00Z");
const who = { patientName: "Mitu Rahman", patientPhone: "+8801911000000" };

describe("clinic rules", () => {
  let c: Clinic;
  let doctor: Awaited<ReturnType<typeof makeDoctor>>;

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "Asia/Dhaka" });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    const long = await makeService(c.db, 90, "Root canal");
    doctor = await makeDoctor(c.db, {
      name: "Dr. Imran Kabir",
      services: [svc, long],
      windows: [
        { startTime: "09:00", endTime: "13:00" },
        { startTime: "14:00", endTime: "17:00" },
      ],
    });
    // A holiday: Thursday 5 March all day (clinic time)
    await c.db.doctorTimeOff.create({
      data: {
        doctorId: doctor.id,
        startsAt: new Date("2026-03-04T18:00:00Z"),
        endsAt: new Date("2026-03-05T18:00:00Z"),
        reason: "Public holiday",
      },
    });
  });

  const tryBook = async (date: string, time: string, service = "Check-up") => {
    const p = await makePatient(c.db);
    return callTool(
      c,
      p.id,
      "book_appointment",
      { dentist: "Imran", service, date, time, ...who },
      { now: NOW },
    );
  };

  it.each([
    ["before opening", "2026-03-03", "08:30"],
    ["lunch break", "2026-03-03", "13:00"],
    ["after closing", "2026-03-03", "17:00"],
    ["off the slot grid", "2026-03-03", "10:15"],
    ["on a holiday", "2026-03-05", "10:00"],
    ["earlier today", "2026-03-02", "09:00"],
    ["today inside the 2-hour notice", "2026-03-02", "11:30"],
  ])("refuses %s", async (_label, date, time) => {
    const r = await tryBook(date, time);
    expect(r.ok).toBe(false);
    expect(
      await c.db.appointment.count({
        where: {
          doctorId: doctor.id,
          date: new Date(`${date}T00:00:00Z`),
          time,
        },
      }),
    ).toBe(0);
  });

  it("refuses a past date and a date beyond the booking window, saying why", async () => {
    const past = await tryBook("2026-02-27", "10:00");
    expect(past.code).toBe("PAST_DATE");
    const far = await tryBook("2026-04-15", "10:00");
    expect(far.code).toBe("OUTSIDE_WINDOW");
  });

  it("accepts today after the notice period", async () => {
    const r = await tryBook("2026-03-02", "12:00");
    expect(r.ok, r.say).toBe(true);
  });

  it("a 90-minute treatment must fit inside one working window and blocks 90 minutes", async () => {
    const slots = await c.booking.getSlotsForDay(
      c.db,
      {
        doctorId: doctor.id,
        date: "2026-03-03",
        serviceId: (
          await c.db.service.findFirstOrThrow({ where: { name: "Root canal" } })
        ).id,
      },
      NOW,
    );
    const times = slots.map((s) => s.time);
    expect(times).toContain("11:00"); // 11:00-12:30 fits before 13:00
    expect(times).toContain("11:30"); // 11:30-13:00 ends exactly at lunch
    expect(times).not.toContain("12:00"); // would run into lunch
    expect(times).toContain("15:30"); // 15:30-17:00 ends exactly at closing
    expect(times).not.toContain("16:00"); // would run past 17:00
    const r = await tryBook("2026-03-03", "09:00", "Root canal");
    const row = await c.db.appointment.findUniqueOrThrow({
      where: { id: r.appointmentId },
    });
    expect((Number(row.endsAt) - Number(row.startsAt)) / 60_000).toBe(90);
    for (const t of ["09:30", "10:00"])
      expect((await tryBook("2026-03-03", t)).ok).toBe(false);
    expect((await tryBook("2026-03-03", "10:30")).ok).toBe(true);
  });
});

describe("buffers between visits (CLINIC_BUFFER_MINUTES=15)", () => {
  let c: Clinic;
  let doctor: Awaited<ReturnType<typeof makeDoctor>>;

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "Asia/Dhaka", bufferMinutes: 15 });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    doctor = await makeDoctor(c.db, {
      name: "Dr. Buffer Test",
      services: [svc],
    });
  });

  it("keeps the buffer free before and after a booked visit", async () => {
    const p = await makePatient(c.db);
    const r = await callTool(
      c,
      p.id,
      "book_appointment",
      {
        dentist: "Buffer",
        service: "Check-up",
        date: "2026-03-03",
        time: "10:00",
        ...who,
      },
      { now: NOW },
    );
    expect(r.ok, r.say).toBe(true);
    const slots = (
      await c.booking.getSlotsForDay(
        c.db,
        {
          doctorId: doctor.id,
          date: "2026-03-03",
          serviceId: (await c.db.service.findFirstOrThrow()).id,
        },
        NOW,
      )
    ).map((s) => s.time);
    // 10:00-10:30 booked; 09:30 would end at 10:00 (no gap), 10:30 would start with no gap
    expect(slots).not.toContain("09:30");
    expect(slots).not.toContain("10:30");
    expect(slots).toContain("09:00");
    expect(slots).toContain("11:00");
    const q = await makePatient(c.db);
    const tooClose = await callTool(
      c,
      q.id,
      "book_appointment",
      {
        dentist: "Buffer",
        service: "Check-up",
        date: "2026-03-03",
        time: "10:30",
        ...who,
      },
      { now: NOW },
    );
    expect(tooClose.ok).toBe(false);
  });
});

describe("bad input", () => {
  let c: Clinic;
  let doctor: Awaited<ReturnType<typeof makeDoctor>>;

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "Asia/Dhaka" });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    doctor = await makeDoctor(c.db, {
      name: "Dr. Shirin Sultana",
      services: [svc],
    });
    await makeDoctor(c.db, { name: "Dr. Shirin Begum", services: [svc] });
  });

  const base = {
    dentist: "Shirin Sultana",
    service: "Check-up",
    time: "10:00",
    ...who,
  };
  const run = async (name: string, args: Record<string, unknown>) => {
    const p = await makePatient(c.db);
    const r = await callTool(c, p.id, name, args, { now: NOW });
    return {
      r,
      count: await c.db.appointment.count({ where: { userId: p.id } }),
    };
  };

  it("'next Friday' is never guessed: the agent must ask which of two dates", async () => {
    const { r, count } = await run("book_appointment", {
      ...base,
      date: "next Friday",
    });
    expect(r.code).toBe("AMBIGUOUS_DATE");
    expect(r.candidates).toEqual(["2026-03-06", "2026-03-13"]);
    expect(r.say).toBe(
      "Do you mean Friday, March 6, 2026 or Friday, March 13, 2026?",
    );
    expect(count).toBe(0);
  });

  it("'Friday' is the coming Friday; 'Monday' said on a Monday is asked about", async () => {
    expect(
      (await run("check_availability", { ...base, date: "Friday" })).r.date,
    ).toBe("2026-03-06");
    const monday = (
      await run("check_availability", { ...base, date: "monday" })
    ).r;
    expect(monday.code).toBe("AMBIGUOUS_DATE");
    expect(monday.candidates).toEqual(["2026-03-02", "2026-03-09"]);
  });

  it.each(["sometime soon", "the 31st", "2026-02-30", "", null])(
    "unclear date %j books nothing",
    async (date) => {
      const { r, count } = await run("book_appointment", { ...base, date });
      expect(r.ok).toBe(false);
      expect(["UNCLEAR_DATE", "AMBIGUOUS_DATE"]).toContain(r.code);
      expect(count).toBe(0);
    },
  );

  it.each([
    [{ patientName: undefined }, "MISSING_NAME"],
    [{ patientName: "  " }, "MISSING_NAME"],
    [{ patientName: "1234" }, "MISSING_NAME"],
    [{ patientPhone: undefined }, "MISSING_PHONE"],
    [{ patientPhone: "12" }, "MISSING_PHONE"],
    [{ patientPhone: "call me" }, "MISSING_PHONE"],
    [{ patientName: undefined, patientPhone: undefined }, "MISSING_DETAILS"],
    [{ time: "ten-ish" }, "UNCLEAR_TIME"],
    [{ dentist: undefined }, "MISSING_DENTIST"],
    [{ dentist: "Shirin" }, "UNKNOWN_DENTIST"], // two Shirins: asks which
    [{ dentist: "Dr. Who" }, "UNKNOWN_DENTIST"],
    [{ service: "Teeth whitening laser" }, "UNKNOWN_SERVICE"],
  ])("%j -> %s, nothing booked", async (override, code) => {
    const { r, count } = await run("book_appointment", {
      ...base,
      date: "2026-03-03",
      ...override,
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe(code);
    expect(r.say.length).toBeGreaterThan(5);
    expect(count).toBe(0);
  });

  it("a dentist with no working hours (unfinished or test profile) is never offered", async () => {
    const svc = await c.db.service.findFirstOrThrow({
      where: { name: "Check-up" },
    });
    await makeDoctor(c.db, {
      name: "Dr. Ghost Entry",
      services: [svc],
      windows: [],
    });
    const { r, count } = await run("book_appointment", {
      ...base,
      dentist: "Ghost",
      date: "2026-03-03",
    });
    expect(r.code).toBe("UNKNOWN_DENTIST");
    expect(r.options).not.toContain("Dr. Ghost Entry");
    expect(count).toBe(0);
  });

  it("a slot that disappears between offer and confirm: refused, with fresh alternatives", async () => {
    const [p, q] = await Promise.all([makePatient(c.db), makePatient(c.db)]);
    const offer = await callTool(
      c,
      p.id,
      "check_availability",
      { dentist: "Sultana", date: "2026-03-04" },
      { now: NOW },
    );
    const offered = offer.slots?.[0].time;
    await callTool(
      c,
      q.id,
      "book_appointment",
      { ...base, date: "2026-03-04", time: offered },
      { now: NOW },
    );
    const r = await callTool(
      c,
      p.id,
      "book_appointment",
      { ...base, date: "2026-03-04", time: offered },
      { now: NOW },
    );
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SLOT_TAKEN");
    expect(r.say).toMatch(/^Sorry, that time is no longer free/);
    expect(r.slots?.map((s) => s.time)).not.toContain(offered);
    expect(
      (await activeFor(c.db, doctor.id)).filter(
        (a) =>
          a.time === offered && a.date.toISOString().startsWith("2026-03-04"),
      ),
    ).toHaveLength(1);
  });

  it("a missing profile phone is saved from the call", async () => {
    const p = await makePatient(c.db, { phone: null });
    const r = await callTool(
      c,
      p.id,
      "book_appointment",
      { ...base, date: "2026-03-10", patientPhone: "+880 1911-000 000" },
      { now: NOW },
    );
    expect(r.ok, r.say).toBe(true);
    expect(
      (await c.db.user.findUniqueOrThrow({ where: { id: p.id } })).phone,
    ).toBe("+8801911000000");
  });

  it("forged, expired or missing patient tokens book nothing", async () => {
    const p = await makePatient(c.db);
    const real = c.token.signPatientToken(p.id, NOW) as string;
    const forged = `${real.slice(0, -4)}AAAA`;
    const expired = c.token.signPatientToken(
      p.id,
      new Date(NOW.getTime() - 3 * 36e5),
    ) as string;
    for (const token of [forged, expired, "", "v1.x.1.y"]) {
      const r = await callTool(
        c,
        null,
        "book_appointment",
        { ...base, date: "2026-03-11" },
        { now: NOW, token },
      );
      expect(r.code).toBe("UNAUTHENTICATED");
    }
    expect(await c.db.appointment.count({ where: { userId: p.id } })).toBe(0);
  });

  it("the HTTP endpoint rejects calls without Vapi's secret", async () => {
    const { POST } = await import("@/app/api/vapi/tools/route");
    const p = await makePatient(c.db);
    const body = JSON.stringify(
      vapiMessage(c, p.id, [{ name: "list_my_appointments" }], {
        now: new Date(),
      }),
    );
    const res = await POST(
      new Request("http://x/api/vapi/tools", {
        method: "POST",
        body,
        headers: { "x-vapi-secret": "wrong-secret-0123456789" },
      }),
    );
    expect(res.status).toBe(401);
    const ok = await POST(
      new Request("http://x/api/vapi/tools", {
        method: "POST",
        body,
        headers: { "x-vapi-secret": VAPI_SECRET },
      }),
    );
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as { results: { result: string }[] };
    expect(JSON.parse(json.results[0].result).ok).toBe(true);
  });
});

describe("clinic timezone not configured", () => {
  let c: Clinic;
  beforeAll(async () => {
    c = await loadClinic({ timeZone: "UTC", timezoneConfigured: false });
  });
  afterAll(() => {
    process.env.CLINIC_TIMEZONE = "Asia/Dhaka";
  });

  it("voice booking refuses to run rather than book in UTC by accident", async () => {
    const p = await makePatient(c.db);
    const r = await callTool(
      c,
      p.id,
      "book_appointment",
      {
        dentist: "Sultana",
        service: "Check-up",
        date: "2026-03-12",
        time: "10:00",
        ...who,
      },
      { now: NOW },
    );
    expect(r.code).toBe("NOT_CONFIGURED");
    expect(await c.db.appointment.count({ where: { userId: p.id } })).toBe(0);
  });
});
