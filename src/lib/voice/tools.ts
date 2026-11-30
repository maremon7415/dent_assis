/**
 * The voice agent's booking tools. Every handler goes through the same booking service as the web
 * (src/lib/booking.ts: locks, slotKey, clinic rules), and every sentence it gives the agent to read
 * back is built from the stored appointment row, never from the agent's own words.
 *
 * Handlers never throw for expected outcomes: they return { ok: false, code, say } so the agent can
 * explain and offer something else. Unexpected errors propagate (the claim is released, Vapi retries).
 */
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { siteConfig } from "@/config/site";
import { checkBookableDate } from "../availability";
import {
  ACTIVE_STATUSES,
  appointmentInterval,
  cancelBooking,
  clinicRules,
  createBooking,
  getSlotsForDay,
  rescheduleBooking,
} from "../booking";
import { AppError, toFailure } from "../errors";
import { clinicTimeZone, localToUtc, TIME_RE, todayInClinic } from "../time";
import { resolveCallerDate } from "./dates";
import type { ToolResult } from "./idempotency";
import { spokenDate, spokenTime } from "./speech";

export interface ToolContext {
  db: PrismaClient;
  userId: string;
  callerTimeZone?: string | null;
  now: Date;
}

export const TOOL_NAMES = [
  "check_availability",
  "book_appointment",
  "list_my_appointments",
  "reschedule_appointment",
  "cancel_appointment",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Tools that change the calendar; they run exactly once per toolCall id. */
export const MUTATING_TOOLS: ReadonlySet<ToolName> = new Set([
  "book_appointment",
  "reschedule_appointment",
  "cancel_appointment",
]);

const fail = (code: string, say: string, extra: object = {}): ToolResult => ({
  ok: false,
  code,
  say,
  ...extra,
});

function fromError(error: unknown): ToolResult {
  const f = toFailure(error);
  if (f.code === "INTERNAL") throw error;
  return fail(f.code, f.error);
}

// ---------- argument parsing ----------

const text = (max: number) => z.string().trim().min(1).max(max);
const NAME_RE = /\p{L}/u;

/** 7 to 15 digits, in any common spoken/written format. */
export function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  if (!/^[+()\d\s.-]+$/.test(raw.trim())) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return `${raw.trim().startsWith("+") ? "+" : ""}${digits}`;
}

function resolveDate(raw: unknown, now: Date): ToolResult | string {
  const r = resolveCallerDate(raw, now, clinicTimeZone());
  if (r.ok) return r.date;
  if (r.reason === "AMBIGUOUS") {
    const [a, b] = r.candidates;
    return fail(
      "AMBIGUOUS_DATE",
      `Do you mean ${spokenDate(a)} or ${spokenDate(b)}?`,
      { candidates: r.candidates },
    );
  }
  return fail(
    "UNCLEAR_DATE",
    `Which date would you like? Today is ${spokenDate(todayInClinic(now, clinicTimeZone()))}.`,
  );
}

function resolveTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (TIME_RE.test(t)) return t;
  // "9:30" -> "09:30"
  if (/^\d:[0-5]\d$/.test(t)) return `0${t}`;
  return null;
}

async function findDoctor(db: PrismaClient, raw: unknown) {
  if (typeof raw !== "string" || !raw.trim())
    return { error: "missing" as const };
  const q = raw.trim().toLowerCase();
  // Only dentists with working hours: an unfinished or test profile is never offered on a call.
  const doctors = await db.doctor.findMany({
    where: { isActive: true, schedules: { some: {} } },
    select: { id: true, slug: true, name: true },
  });
  const bySlug = doctors.find((d) => d.slug === q);
  if (bySlug) return { doctor: bySlug };
  const bare = (s: string) =>
    s
      .toLowerCase()
      .replace(/^dr\.?\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
  const exact = doctors.filter((d) => bare(d.name) === bare(q));
  if (exact.length === 1) return { doctor: exact[0] };
  const partial = doctors.filter((d) => bare(d.name).includes(bare(q)));
  if (partial.length === 1) return { doctor: partial[0] };
  return {
    error: partial.length > 1 ? ("ambiguous" as const) : ("unknown" as const),
    options: (partial.length > 1 ? partial : doctors).map((d) => d.name),
  };
}

async function findService(db: PrismaClient, raw: unknown) {
  if (raw == null || (typeof raw === "string" && !raw.trim()))
    return { service: null };
  if (typeof raw !== "string") return { error: "unknown" as const };
  const q = raw.trim().toLowerCase();
  const services = await db.service.findMany({
    where: { isActive: true },
    select: { id: true, slug: true, name: true },
  });
  const hit =
    services.find((s) => s.slug === q) ??
    services.find((s) => s.name.toLowerCase() === q) ??
    (() => {
      const partial = services.filter((s) => s.name.toLowerCase().includes(q));
      return partial.length === 1 ? partial[0] : undefined;
    })();
  return hit
    ? { service: hit }
    : { error: "unknown" as const, options: services.map((s) => s.name) };
}

async function doctorAndService(
  db: PrismaClient,
  args: Record<string, unknown>,
): Promise<
  | ToolResult
  | {
      doctor: { id: string; name: string };
      service: { id: string; name: string } | null;
    }
> {
  const d = await findDoctor(db, args.dentist);
  if (!("doctor" in d) || !d.doctor) {
    return fail(
      d.error === "missing" ? "MISSING_DENTIST" : "UNKNOWN_DENTIST",
      d.error === "ambiguous"
        ? `Which dentist do you mean: ${d.options?.join(", ")}?`
        : `Which dentist would you like? We have ${d.options?.join(", ") ?? "several dentists"}.`,
      { options: d.options ?? [] },
    );
  }
  const s = await findService(db, args.service);
  if ("error" in s) {
    return fail(
      "UNKNOWN_SERVICE",
      `Which treatment is it for? We offer ${s.options?.join(", ")}.`,
      { options: s.options ?? [] },
    );
  }
  return { doctor: d.doctor, service: s.service };
}

async function slotsSay(
  ctx: ToolContext,
  doctorId: string,
  serviceId: string | null,
  date: string,
  limit = 6,
) {
  const slots = await getSlotsForDay(
    ctx.db,
    { doctorId, date, serviceId },
    ctx.now,
  );
  return slots.slice(0, limit).map((s) => {
    const spoken = spokenTime(s.startsAt, ctx.callerTimeZone);
    return { time: s.time, startsAt: spoken.startsAt, say: spoken.say };
  });
}

function unbookableDateReason(date: string, now: Date): ToolResult | null {
  const check = checkBookableDate(date, now, clinicRules());
  if (check.ok) return null;
  return check.reason === "PAST_DATE"
    ? fail(
        "PAST_DATE",
        `${spokenDate(date)} has already passed. Which day would you like?`,
      )
    : fail(
        "OUTSIDE_WINDOW",
        `We can book up to ${siteConfig.clinic.bookingWindowDays} days ahead. Which earlier day would suit you?`,
      );
}

// ---------- tools ----------

async function checkAvailability(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const date = resolveDate(args.date, ctx.now);
  if (typeof date !== "string") return date;
  const bad = unbookableDateReason(date, ctx.now);
  if (bad) return bad;
  const ds = await doctorAndService(ctx.db, args);
  if ("ok" in ds) return ds;
  try {
    const slots = await slotsSay(
      ctx,
      ds.doctor.id,
      ds.service?.id ?? null,
      date,
    );
    if (slots.length === 0) {
      return {
        ok: true,
        date,
        dentist: ds.doctor.name,
        slots: [],
        say: `${ds.doctor.name} has no free times on ${spokenDate(date)}. Would another day suit you?`,
      };
    }
    return {
      ok: true,
      date,
      dentist: ds.doctor.name,
      service: ds.service?.name ?? null,
      slots,
      say: `${ds.doctor.name} is free on ${spokenDate(date)} at ${slots
        .map((s) => s.say.replace(/^.* at /, "").replace(" (clinic time)", ""))
        .join(", ")} (clinic time).`,
    };
  } catch (error) {
    return fromError(error);
  }
}

const patientName = text(80).refine((v) => NAME_RE.test(v));

async function confirmedResult(
  ctx: ToolContext,
  appointmentId: string,
  verb: "booked" | "moved" | "already booked",
): Promise<ToolResult> {
  // Read the row back: what we say is exactly what is stored.
  const a = await ctx.db.appointment.findUniqueOrThrow({
    where: { id: appointmentId },
    include: {
      doctor: { select: { name: true } },
      service: { select: { name: true } },
    },
  });
  const interval = appointmentInterval(a);
  if (!interval) throw new Error("Stored appointment has no start time");
  const spoken = spokenTime(interval.startsAt, ctx.callerTimeZone);
  const what = a.service?.name ?? a.reason ?? "appointment";
  return {
    ok: true,
    appointmentId: a.id,
    status: a.status,
    dentist: a.doctor.name,
    service: a.service?.name ?? null,
    startsAt: spoken.startsAt,
    endsAt: interval.endsAt.toISOString(),
    clinicDate: spoken.clinicDate,
    clinicTime: spoken.clinicTime,
    timeZone: spoken.timeZone,
    say:
      verb === "moved"
        ? `Done. Your ${what} with ${a.doctor.name} is now on ${spoken.say}.`
        : verb === "already booked"
          ? `You're already booked: ${what} with ${a.doctor.name} on ${spoken.say}.`
          : `You're booked: ${what} with ${a.doctor.name} on ${spoken.say}.`,
  };
}

/** The patient's active booking with this doctor at exactly this start, if any (retry or repeat). */
async function existingExact(
  ctx: ToolContext,
  doctorId: string,
  startsAt: Date,
) {
  return ctx.db.appointment.findFirst({
    where: {
      userId: ctx.userId,
      doctorId,
      startsAt,
      status: { in: ACTIVE_STATUSES },
    },
    select: { id: true },
  });
}

async function bookAppointment(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const who = patientName.safeParse(args.patientName);
  const phone = normalisePhone(args.patientPhone);
  if (!who.success && !phone)
    return fail(
      "MISSING_DETAILS",
      "May I have the patient's full name and a phone number?",
    );
  if (!who.success)
    return fail("MISSING_NAME", "May I have the patient's full name?");
  if (!phone)
    return fail(
      "MISSING_PHONE",
      "What phone number can the clinic reach you on?",
    );

  const date = resolveDate(args.date, ctx.now);
  if (typeof date !== "string") return date;
  const time = resolveTime(args.time);
  if (!time)
    return fail(
      "UNCLEAR_TIME",
      "What time would you like? I'll check what's free.",
    );
  const bad = unbookableDateReason(date, ctx.now);
  if (bad) return bad;
  const ds = await doctorAndService(ctx.db, args);
  if ("ok" in ds) return ds;

  const startsAt = localToUtc(date, time, clinicTimeZone());
  if (!startsAt)
    return fail(
      "INVALID_TIME",
      `${time} doesn't exist on ${spokenDate(date)} because the clocks change. Please pick another time.`,
    );
  const already = await existingExact(ctx, ds.doctor.id, startsAt);
  if (already) return confirmedResult(ctx, already.id, "already booked");

  const user = await ctx.db.user.findUnique({
    where: { id: ctx.userId },
    select: { firstName: true, lastName: true, phone: true, deletedAt: true },
  });
  if (!user || user.deletedAt)
    return fail(
      "UNAUTHENTICATED",
      "I can't find your account. Please sign in again.",
    );

  const accountName = [user.firstName, user.lastName].filter(Boolean).join(" ");
  const notes: string[] = [];
  if (accountName.toLowerCase() !== who.data.toLowerCase())
    notes.push(`Patient name given on the call: ${who.data}`);
  if (user.phone && normalisePhone(user.phone) !== phone)
    notes.push(`Phone given on the call: ${phone}`);

  try {
    const created = await createBooking(
      {
        userId: ctx.userId,
        doctorId: ds.doctor.id,
        serviceId: ds.service?.id ?? null,
        date,
        time,
        notes: notes.length
          ? `Booked by voice. ${notes.join(". ")}.`
          : "Booked by voice.",
      },
      ctx.now,
      ctx.db,
    );
    if (!user.phone)
      await ctx.db.user.update({ where: { id: ctx.userId }, data: { phone } });
    return confirmedResult(ctx, created.id, "booked");
  } catch (error) {
    const f = toFailure(error);
    if (f.code === "CONFLICT" || f.code === "SLOT_TAKEN") {
      // A repeat of a booking that already went through (new toolCall id, same request).
      const again = await existingExact(ctx, ds.doctor.id, startsAt);
      if (again) return confirmedResult(ctx, again.id, "already booked");
    }
    if (
      f.code === "SLOT_TAKEN" ||
      (f.code === "VALIDATION" && /not available/.test(f.error))
    ) {
      // The slot went between offer and confirm (or was never offered): offer fresh ones.
      const slots = await slotsSay(
        ctx,
        ds.doctor.id,
        ds.service?.id ?? null,
        date,
        3,
      );
      return fail(
        f.code === "SLOT_TAKEN" ? "SLOT_TAKEN" : "SLOT_UNAVAILABLE",
        slots.length
          ? `Sorry, that time is no longer free. ${ds.doctor.name} can still see you on ${spokenDate(date)} at ${slots
              .map((s) =>
                s.say.replace(/^.* at /, "").replace(" (clinic time)", ""),
              )
              .join(", ")} (clinic time). Which would you like?`
          : `Sorry, that time is no longer free and ${ds.doctor.name} has nothing else that day. Would another day suit you?`,
        { slots },
      );
    }
    return fromError(error);
  }
}

async function listMyAppointments(ctx: ToolContext): Promise<ToolResult> {
  const rows = await ctx.db.appointment.findMany({
    where: {
      userId: ctx.userId,
      status: { in: ACTIVE_STATUSES },
      startsAt: { gt: ctx.now },
    },
    orderBy: { startsAt: "asc" },
    take: 10,
    include: {
      doctor: { select: { name: true } },
      service: { select: { name: true } },
    },
  });
  const appointments = rows.map((a) => {
    const spoken = spokenTime(a.startsAt as Date, ctx.callerTimeZone);
    return {
      appointmentId: a.id,
      dentist: a.doctor.name,
      service: a.service?.name ?? null,
      startsAt: spoken.startsAt,
      say: `${a.service?.name ?? a.reason ?? "Appointment"} with ${a.doctor.name} on ${spoken.say}`,
    };
  });
  return {
    ok: true,
    appointments,
    say: appointments.length
      ? `You have ${appointments.length} upcoming: ${appointments.map((a) => a.say).join("; ")}.`
      : "You have no upcoming appointments.",
  };
}

async function rescheduleAppointment(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (typeof args.appointmentId !== "string" || !args.appointmentId)
    return fail(
      "MISSING_APPOINTMENT",
      "Which appointment would you like to move?",
    );
  const date = resolveDate(args.date, ctx.now);
  if (typeof date !== "string") return date;
  const time = resolveTime(args.time);
  if (!time) return fail("UNCLEAR_TIME", "What time would you like instead?");
  const bad = unbookableDateReason(date, ctx.now);
  if (bad) return bad;
  try {
    const { next } = await rescheduleBooking(
      { userId: ctx.userId, appointmentId: args.appointmentId, date, time },
      ctx.now,
      ctx.db,
    );
    return confirmedResult(ctx, next.id, "moved");
  } catch (error) {
    const f = toFailure(error);
    if (f.code === "CONFLICT") {
      // A repeat of a move that already happened: the old visit points at an active one at that time.
      const startsAt = localToUtc(date, time, clinicTimeZone());
      const moved = await ctx.db.appointment.findFirst({
        where: {
          rescheduledFromId: args.appointmentId,
          userId: ctx.userId,
          status: { in: ACTIVE_STATUSES },
          ...(startsAt ? { startsAt } : {}),
        },
        select: { id: true },
      });
      if (moved) return confirmedResult(ctx, moved.id, "moved");
    }
    return fromError(error);
  }
}

async function cancelAppointment(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (typeof args.appointmentId !== "string" || !args.appointmentId)
    return fail(
      "MISSING_APPOINTMENT",
      "Which appointment would you like to cancel?",
    );
  const reason =
    typeof args.reason === "string"
      ? args.reason.trim().slice(0, 500) || null
      : null;
  try {
    const a = await cancelBooking(
      {
        appointmentId: args.appointmentId,
        userId: ctx.userId,
        by: "PATIENT",
        reason,
      },
      ctx.now,
      ctx.db,
    );
    const interval = appointmentInterval(a);
    return {
      ok: true,
      appointmentId: a.id,
      status: a.status,
      say: `Your appointment on ${interval ? spokenTime(interval.startsAt, ctx.callerTimeZone).say : "that day"} is cancelled.`,
    };
  } catch (error) {
    if (error instanceof AppError && error.code === "CONFLICT") {
      const a = await ctx.db.appointment.findFirst({
        where: { id: args.appointmentId, userId: ctx.userId },
        select: { id: true, status: true },
      });
      if (a?.status === "CANCELLED")
        return {
          ok: true,
          appointmentId: a.id,
          status: a.status,
          say: "That appointment is already cancelled.",
        };
    }
    return fromError(error);
  }
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  switch (name as ToolName) {
    case "check_availability":
      return checkAvailability(ctx, args);
    case "book_appointment":
      return bookAppointment(ctx, args);
    case "list_my_appointments":
      return listMyAppointments(ctx);
    case "reschedule_appointment":
      return rescheduleAppointment(ctx, args);
    case "cancel_appointment":
      return cancelAppointment(ctx, args);
    default:
      return fail("UNKNOWN_TOOL", "Sorry, I can't do that here.");
  }
}
