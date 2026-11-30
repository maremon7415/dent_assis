/**
 * Shared fixture for the booking integration tests. Loads the booking code with a given clinic
 * timezone (and buffer), wipes the test database, and creates dentists, services and patients.
 */
import type { PrismaClient } from "@prisma/client";
import { vi } from "vitest";

export const VAPI_SECRET = "test-vapi-secret-0123456789";

export async function loadClinic(opts: {
  timeZone: string;
  bufferMinutes?: number;
  timezoneConfigured?: boolean;
}) {
  vi.resetModules();
  if (opts.timezoneConfigured === false) delete process.env.CLINIC_TIMEZONE;
  else process.env.CLINIC_TIMEZONE = opts.timeZone;
  process.env.CLINIC_BUFFER_MINUTES = String(opts.bufferMinutes ?? 0);
  process.env.VAPI_SERVER_SECRET = VAPI_SECRET;
  const [prismaMod, booking, handler, token, time] = await Promise.all([
    import("@/lib/prisma"),
    import("@/lib/booking"),
    import("@/lib/voice/handler"),
    import("@/lib/voice/token"),
    import("@/lib/time"),
  ]);
  const db = prismaMod.prisma as PrismaClient;
  const dbName = new URL(process.env.DATABASE_URL ?? "").pathname;
  if (!dbName.includes("test"))
    throw new Error(`Refusing to wipe ${dbName}: not a test database`);
  return { db, booking, handler, token, time };
}

export type Clinic = Awaited<ReturnType<typeof loadClinic>>;

export async function wipe(db: PrismaClient) {
  await db.$executeRawUnsafe(
    `TRUNCATE voice_tool_calls, reviews, visit_notes, appointments, doctor_time_off, doctor_schedules, "_DoctorServices", services, doctors, users CASCADE`,
  );
}

let seq = 0;
const uid = (p: string) =>
  `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

export async function makeDoctor(
  db: PrismaClient,
  opts: {
    name?: string;
    windows?: { startTime: string; endTime: string }[];
    services: { id: string }[];
  },
) {
  const id = uid("doc");
  const windows = opts.windows ?? [{ startTime: "09:00", endTime: "17:00" }];
  return db.doctor.create({
    data: {
      id,
      slug: id,
      name: opts.name ?? `Dr. Test ${id}`,
      email: `${id}@test.invalid`,
      phone: "+10000000000",
      speciality: "General",
      imageUrl: "data:image/svg+xml;utf8,x",
      gender: "FEMALE",
      services: { connect: opts.services },
      schedules: {
        create: [0, 1, 2, 3, 4, 5, 6].flatMap((weekday) =>
          windows.map((w) => ({ weekday, ...w })),
        ),
      },
    },
  });
}

export async function makeService(
  db: PrismaClient,
  durationMinutes = 30,
  name?: string,
) {
  const id = uid("svc");
  return db.service.create({
    data: {
      id,
      slug: id,
      name: name ?? `Service ${durationMinutes}m ${id}`,
      description: "test",
      durationMinutes,
      priceCents: 1000,
      category: "Test",
    },
  });
}

export async function makePatient(
  db: PrismaClient,
  opts: { phone?: string | null } = {},
) {
  const id = uid("pat");
  return db.user.create({
    data: {
      clerkId: id,
      email: `${id}@test.invalid`,
      firstName: "Pat",
      lastName: id,
      phone: opts.phone ?? null,
    },
  });
}

/** A Vapi "tool-calls" message, as Vapi sends it. */
export function vapiMessage(
  c: Clinic,
  userId: string | null,
  calls: { id?: string; name: string; args?: Record<string, unknown> }[],
  opts: { callerTimeZone?: string; now: Date; token?: string },
) {
  const patientToken =
    opts.token ??
    (userId ? c.token.signPatientToken(userId, opts.now) : undefined);
  return {
    message: {
      type: "tool-calls",
      call: {
        id: "call_1",
        assistantOverrides: {
          variableValues: { patientToken, callerTimeZone: opts.callerTimeZone },
        },
      },
      toolCallList: calls.map((x) => ({
        id: x.id ?? uid("tc_"),
        type: "function",
        // Vapi sends arguments as an object; some versions send a JSON string. Use both.
        function: {
          name: x.name,
          arguments: seq % 2 ? (x.args ?? {}) : JSON.stringify(x.args ?? {}),
        },
      })),
    },
  };
}

export interface ParsedResult {
  ok: boolean;
  code?: string;
  say: string;
  appointmentId?: string;
  startsAt?: string;
  clinicDate?: string;
  clinicTime?: string;
  slots?: { time: string; startsAt: string; say: string }[];
  candidates?: string[];
  [k: string]: unknown;
}

/** Send tool calls through the real handler and parse each result. */
export async function callTools(
  c: Clinic,
  userId: string | null,
  calls: { id?: string; name: string; args?: Record<string, unknown> }[],
  opts: { callerTimeZone?: string; now: Date; token?: string },
): Promise<ParsedResult[]> {
  const out = (await c.handler.handleVapiMessage(
    vapiMessage(c, userId, calls, opts),
    opts.now,
    c.db,
  )) as { results: { toolCallId: string; result: string }[] };
  return out.results.map((r) => JSON.parse(r.result) as ParsedResult);
}

export async function callTool(
  c: Clinic,
  userId: string | null,
  name: string,
  args: Record<string, unknown>,
  opts: { callerTimeZone?: string; now: Date; id?: string; token?: string },
): Promise<ParsedResult> {
  const [r] = await callTools(c, userId, [{ id: opts.id, name, args }], opts);
  return r;
}

export const activeFor = (db: PrismaClient, doctorId: string) =>
  db.appointment.findMany({
    where: { doctorId, status: { in: ["PENDING", "CONFIRMED"] } },
    orderBy: { startsAt: "asc" },
  });
