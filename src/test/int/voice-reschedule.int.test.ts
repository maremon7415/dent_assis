/**
 * Rescheduling frees the old slot and takes the new one in one transaction: a failure in the middle
 * leaves the original booking exactly as it was (never both, never neither). Cancellation frees the slot.
 */
import type { PrismaClient } from "@prisma/client";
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
const book = (dentist: string, date: string, time: string) => ({
  dentist,
  service: "Check-up",
  date,
  time,
  patientName: "Selina Parvin",
  patientPhone: "+8801811000000",
});

describe("reschedule and cancel", () => {
  let c: Clinic;
  let doctor: Awaited<ReturnType<typeof makeDoctor>>;

  beforeAll(async () => {
    c = await loadClinic({ timeZone: "Asia/Dhaka" });
    await wipe(c.db);
    const svc = await makeService(c.db, 30, "Check-up");
    doctor = await makeDoctor(c.db, {
      name: "Dr. Tanvir Ahmed",
      services: [svc],
    });
  });

  const times = async () =>
    (await activeFor(c.db, doctor.id)).map(
      (a) => `${a.date.toISOString().slice(0, 10)} ${a.time}`,
    );

  it("moves the visit: old slot freed (someone else can take it), new slot taken, read-back matches", async () => {
    const p = await makePatient(c.db);
    const b = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-04", "10:00"),
      { now: NOW },
    );
    const r = await callTool(
      c,
      p.id,
      "reschedule_appointment",
      { appointmentId: b.appointmentId, date: "2026-03-05", time: "11:00" },
      { now: NOW },
    );
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toBe(
      "Done. Your Check-up with Dr. Tanvir Ahmed is now on Thursday, March 5, 2026 at 11:00 AM (clinic time).",
    );
    const old = await c.db.appointment.findUniqueOrThrow({
      where: { id: b.appointmentId },
    });
    expect(old.status).toBe("CANCELLED");
    expect(old.slotKey).toBeNull();
    const next = await c.db.appointment.findUniqueOrThrow({
      where: { id: r.appointmentId },
    });
    expect(next.startsAt?.toISOString()).toBe("2026-03-05T05:00:00.000Z");
    expect(next.rescheduledFromId).toBe(old.id);

    const other = await makePatient(c.db);
    const takeOld = await callTool(
      c,
      other.id,
      "book_appointment",
      book("Tanvir", "2026-03-04", "10:00"),
      { now: NOW },
    );
    expect(takeOld.ok, takeOld.say).toBe(true);
  });

  it("new slot taken by someone else: the move fails and the original stays booked and holding its slot", async () => {
    const [p, q] = await Promise.all([makePatient(c.db), makePatient(c.db)]);
    const mine = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-06", "10:00"),
      { now: NOW },
    );
    await callTool(
      c,
      q.id,
      "book_appointment",
      book("Tanvir", "2026-03-06", "12:00"),
      { now: NOW },
    );
    const before = await times();
    const r = await callTool(
      c,
      p.id,
      "reschedule_appointment",
      { appointmentId: mine.appointmentId, date: "2026-03-06", time: "12:00" },
      { now: NOW },
    );
    expect(r.ok).toBe(false);
    expect(await times()).toEqual(before);
    const row = await c.db.appointment.findUniqueOrThrow({
      where: { id: mine.appointmentId },
    });
    expect(row.status).toBe("CONFIRMED");
    expect(row.slotKey).not.toBeNull();
  });

  it("a crash after the old slot is released rolls everything back (neither 'both' nor 'neither')", async () => {
    const p = await makePatient(c.db);
    const mine = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-07", "10:00"),
      { now: NOW },
    );
    const before = await times();
    // A client whose INSERT fails, after the UPDATE that releases the old slot has already run.
    let released = false;
    const crashing = c.db.$extends({
      query: {
        appointment: {
          async update({ args, query }) {
            const r = await query(args);
            if (
              args.data &&
              "slotKey" in args.data &&
              args.data.slotKey === null
            )
              released = true;
            return r;
          },
          create() {
            throw new Error("simulated crash mid-reschedule");
          },
        },
      },
    }) as unknown as PrismaClient;
    await expect(
      c.booking.rescheduleBooking(
        {
          userId: p.id,
          appointmentId: mine.appointmentId as string,
          date: "2026-03-08",
          time: "15:00",
        },
        NOW,
        crashing,
      ),
    ).rejects.toThrow("simulated crash");
    expect(released).toBe(true); // the old slot really was released inside the transaction
    expect(await times()).toEqual(before);
    const row = await c.db.appointment.findUniqueOrThrow({
      where: { id: mine.appointmentId },
    });
    expect(row.status).toBe("CONFIRMED");
    expect(row.cancelledAt).toBeNull();
    expect(row.slotKey).not.toBeNull();
  });

  it("two moves of the same visit at once: one wins, the visit exists exactly once", async () => {
    const p = await makePatient(c.db);
    const mine = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-09", "10:00"),
      { now: NOW },
    );
    const [a, b] = await Promise.all([
      callTool(
        c,
        p.id,
        "reschedule_appointment",
        {
          appointmentId: mine.appointmentId,
          date: "2026-03-09",
          time: "13:00",
        },
        { now: NOW },
      ),
      callTool(
        c,
        p.id,
        "reschedule_appointment",
        {
          appointmentId: mine.appointmentId,
          date: "2026-03-09",
          time: "14:00",
        },
        { now: NOW },
      ),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const active = await c.db.appointment.findMany({
      where: { userId: p.id, status: "CONFIRMED" },
    });
    expect(active).toHaveLength(1);
  });

  it("a retried or repeated move does not move twice or create extra rows", async () => {
    const p = await makePatient(c.db);
    const mine = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-10", "10:00"),
      { now: NOW },
    );
    const move = {
      appointmentId: mine.appointmentId,
      date: "2026-03-10",
      time: "15:00",
    };
    const first = await callTool(c, p.id, "reschedule_appointment", move, {
      now: NOW,
      id: "tc_move",
    });
    const retry = await callTool(c, p.id, "reschedule_appointment", move, {
      now: NOW,
      id: "tc_move",
    });
    const repeat = await callTool(c, p.id, "reschedule_appointment", move, {
      now: NOW,
    });
    expect(retry).toEqual(first);
    expect(repeat.ok).toBe(true);
    expect(repeat.appointmentId).toBe(first.appointmentId);
    expect(await c.db.appointment.count({ where: { userId: p.id } })).toBe(2); // original + moved
  });

  it("cancel frees the slot; a repeated cancel says it's already cancelled", async () => {
    const [p, q] = await Promise.all([makePatient(c.db), makePatient(c.db)]);
    const mine = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-11", "10:00"),
      { now: NOW },
    );
    const r = await callTool(
      c,
      p.id,
      "cancel_appointment",
      { appointmentId: mine.appointmentId, reason: "Travelling" },
      { now: NOW },
    );
    expect(r.ok).toBe(true);
    expect(r.say).toBe(
      "Your appointment on Wednesday, March 11, 2026 at 10:00 AM (clinic time) is cancelled.",
    );
    const again = await callTool(
      c,
      p.id,
      "cancel_appointment",
      { appointmentId: mine.appointmentId },
      { now: NOW },
    );
    expect(again.ok).toBe(true);
    expect(again.say).toBe("That appointment is already cancelled.");
    const take = await callTool(
      c,
      q.id,
      "book_appointment",
      book("Tanvir", "2026-03-11", "10:00"),
      { now: NOW },
    );
    expect(take.ok, take.say).toBe(true);
  });

  it("a patient can't move or cancel someone else's visit", async () => {
    const [p, q] = await Promise.all([makePatient(c.db), makePatient(c.db)]);
    const mine = await callTool(
      c,
      p.id,
      "book_appointment",
      book("Tanvir", "2026-03-12", "10:00"),
      { now: NOW },
    );
    const cancel = await callTool(
      c,
      q.id,
      "cancel_appointment",
      { appointmentId: mine.appointmentId },
      { now: NOW },
    );
    const move = await callTool(
      c,
      q.id,
      "reschedule_appointment",
      { appointmentId: mine.appointmentId, date: "2026-03-12", time: "15:00" },
      { now: NOW },
    );
    expect(cancel.ok).toBe(false);
    expect(move.ok).toBe(false);
    const row = await c.db.appointment.findUniqueOrThrow({
      where: { id: mine.appointmentId },
    });
    expect(row.status).toBe("CONFIRMED");
  });
});
