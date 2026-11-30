/**
 * Double booking: many callers for one slot at the same moment, Vapi retrying one tool call (in
 * parallel and later), and the model repeating a booking under a new call id. One booking, always.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  activeFor,
  type Clinic,
  callTool,
  loadClinic,
  makeDoctor,
  makePatient,
  makeService,
  wipe,
} from "./harness";

vi.mock("@/lib/email", () => ({
  sendBookingEmails: vi.fn(async () => {}),
  sendRescheduleEmails: vi.fn(async () => {}),
  sendCancellationEmail: vi.fn(async () => {}),
}));

const NOW = new Date("2026-03-02T04:00:00Z");
const args = (
  dentist: string,
  date: string,
  time: string,
  service = "Check-up",
) => ({
  dentist,
  service,
  date,
  time,
  patientName: "Karim Hossain",
  patientPhone: "+8801711000000",
});

describe("double booking", () => {
  let c: Clinic;
  let doctor: Awaited<ReturnType<typeof makeDoctor>>;

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "Asia/Dhaka" });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    const long = await makeService(c.db, 90, "Root canal");
    doctor = await makeDoctor(c.db, {
      name: "Dr. Nusrat Jahan",
      services: [svc, long],
    });
  });

  it("12 callers book the same slot at the same moment: exactly one wins", async () => {
    const patients = await Promise.all(
      Array.from({ length: 12 }, () => makePatient(c.db)),
    );
    const results = await Promise.all(
      patients.map((p) =>
        callTool(
          c,
          p.id,
          "book_appointment",
          args("Nusrat", "2026-03-04", "10:00"),
          { now: NOW },
        ),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const losers = results.filter((r) => !r.ok);
    expect(losers).toHaveLength(11);
    for (const r of losers) {
      expect(r.code).toBe("SLOT_TAKEN");
      // the loser is offered fresh times, never the one that was just taken
      expect(r.slots?.map((s) => s.time)).not.toContain("10:00");
      expect(r.slots?.length).toBeGreaterThan(0);
    }
    const rows = (await activeFor(c.db, doctor.id)).filter(
      (a) => a.time === "10:00",
    );
    expect(rows).toHaveLength(1);
  });

  it("overlapping slots of different lengths race: only one of them is stored", async () => {
    const [a, b] = await Promise.all([makePatient(c.db), makePatient(c.db)]);
    const [ra, rb] = await Promise.all([
      callTool(
        c,
        a.id,
        "book_appointment",
        args("Nusrat", "2026-03-05", "10:00", "Root canal"),
        { now: NOW },
      ),
      callTool(
        c,
        b.id,
        "book_appointment",
        args("Nusrat", "2026-03-05", "11:00"),
        { now: NOW },
      ),
    ]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    const day = (await activeFor(c.db, doctor.id)).filter((x) =>
      x.startsAt?.toISOString().startsWith("2026-03-05"),
    );
    expect(day).toHaveLength(1);
  });

  it("Vapi sends the same tool call 6 times at once: one booking, six identical answers", async () => {
    const p = await makePatient(c.db);
    const id = "toolcall_retry_parallel";
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        callTool(
          c,
          p.id,
          "book_appointment",
          args("Nusrat", "2026-03-06", "12:00"),
          { now: NOW, id },
        ),
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(new Set(results.map((r) => r.appointmentId)).size).toBe(1);
    expect(new Set(results.map((r) => r.say)).size).toBe(1);
    expect(await c.db.appointment.count({ where: { userId: p.id } })).toBe(1);
  });

  it("Vapi retries the same tool call a minute later: the stored answer comes back, nothing new", async () => {
    const p = await makePatient(c.db);
    const id = "toolcall_retry_later";
    const first = await callTool(
      c,
      p.id,
      "book_appointment",
      args("Nusrat", "2026-03-06", "13:00"),
      { now: NOW, id },
    );
    const later = new Date(NOW.getTime() + 60_000);
    const second = await callTool(
      c,
      p.id,
      "book_appointment",
      args("Nusrat", "2026-03-06", "13:00"),
      { now: later, id },
    );
    expect(second).toEqual(first);
    expect(await c.db.appointment.count({ where: { userId: p.id } })).toBe(1);
  });

  it("the model repeats the booking under a new call id: told it's already booked, still one row", async () => {
    const p = await makePatient(c.db);
    const first = await callTool(
      c,
      p.id,
      "book_appointment",
      args("Nusrat", "2026-03-06", "14:00"),
      { now: NOW },
    );
    const again = await callTool(
      c,
      p.id,
      "book_appointment",
      args("Nusrat", "2026-03-06", "14:00"),
      { now: NOW },
    );
    expect(again.ok).toBe(true);
    expect(again.appointmentId).toBe(first.appointmentId);
    expect(again.say).toMatch(/^You're already booked/);
    expect(await c.db.appointment.count({ where: { userId: p.id } })).toBe(1);
  });

  it("a repeat from a patient at the upcoming-visit cap is still 'already booked', not 'limit reached'", async () => {
    const p = await makePatient(c.db);
    for (const t of ["09:00", "09:30", "10:00"])
      expect(
        (
          await callTool(
            c,
            p.id,
            "book_appointment",
            args("Nusrat", "2026-03-08", t),
            { now: NOW },
          )
        ).ok,
      ).toBe(true);
    const again = await callTool(
      c,
      p.id,
      "book_appointment",
      args("Nusrat", "2026-03-08", "10:00"),
      { now: NOW },
    );
    expect(again.ok).toBe(true);
    expect(again.say).toMatch(/^You're already booked/);
  });

  it("a call id used by one patient cannot be replayed for another", async () => {
    const [a, b] = await Promise.all([makePatient(c.db), makePatient(c.db)]);
    const id = "toolcall_shared";
    await callTool(
      c,
      a.id,
      "book_appointment",
      args("Nusrat", "2026-03-07", "09:00"),
      { now: NOW, id },
    );
    const r = await callTool(
      c,
      b.id,
      "book_appointment",
      args("Nusrat", "2026-03-07", "09:30"),
      { now: NOW, id },
    );
    expect(r.ok).toBe(false);
    expect(await c.db.appointment.count({ where: { userId: b.id } })).toBe(0);
  });

  it("the database refuses a second active booking of the same start even without the service layer", async () => {
    const [existing] = await activeFor(c.db, doctor.id);
    const p = await makePatient(c.db);
    await expect(
      c.db.appointment.create({
        data: {
          userId: p.id,
          doctorId: doctor.id,
          date: existing.date,
          time: existing.time,
          startsAt: existing.startsAt,
          endsAt: existing.endsAt,
          slotKey: existing.slotKey,
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
});
