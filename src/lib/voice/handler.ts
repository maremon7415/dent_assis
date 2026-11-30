/**
 * Vapi "tool-calls" messages -> booking tools. Authenticates the patient from the signed call variable,
 * runs calendar-changing tools exactly once per toolCall id, and sends the usual emails afterwards.
 */
import { siteConfig } from "@/config/site";
import { defer } from "@/lib/defer";
import {
  sendBookingEmails,
  sendCancellationEmail,
  sendRescheduleEmails,
} from "@/lib/email";
import { AppError, describeForLog } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { runToolOnce, type ToolResult } from "./idempotency";
import { verifyPatientToken } from "./token";
import { MUTATING_TOOLS, runTool, type ToolName } from "./tools";

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

function parseToolCalls(message: Record<string, unknown>): ToolCall[] {
  const list = Array.isArray(message.toolCallList)
    ? message.toolCallList
    : Array.isArray(message.toolCalls)
      ? message.toolCalls
      : [];
  const calls: ToolCall[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    const fn = (raw?.function ?? {}) as Record<string, unknown>;
    if (typeof raw?.id !== "string" || typeof fn.name !== "string") continue;
    let args: unknown = fn.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    calls.push({
      id: raw.id.slice(0, 200),
      name: fn.name,
      args:
        args && typeof args === "object"
          ? (args as Record<string, unknown>)
          : {},
    });
  }
  return calls;
}

/** The call variables the /voice page passed to Vapi (assistantOverrides.variableValues or metadata). */
function callVariables(message: Record<string, unknown>) {
  const call = (message.call ?? {}) as Record<string, unknown>;
  const overrides = (call.assistantOverrides ?? {}) as Record<string, unknown>;
  const sources = [
    overrides.variableValues,
    overrides.metadata,
    call.metadata,
  ] as (Record<string, unknown> | undefined)[];
  const pick = (key: string) =>
    sources.map((s) => s?.[key]).find((v) => typeof v === "string") as
      | string
      | undefined;
  return {
    patientToken: pick("patientToken"),
    callerTimeZone: pick("callerTimeZone"),
  };
}

const result = (toolCallId: string, r: ToolResult) => ({
  toolCallId,
  result: JSON.stringify(r),
});

export async function handleVapiMessage(
  body: unknown,
  now: Date = new Date(),
  db = prisma,
) {
  const message = ((body as Record<string, unknown>)?.message ?? {}) as Record<
    string,
    unknown
  >;
  if (message.type !== "tool-calls") return {};
  const calls = parseToolCalls(message);
  const vars = callVariables(message);

  if (!siteConfig.clinic.timezoneConfigured) {
    console.error(
      "[vapi] CLINIC_TIMEZONE is not set; refusing to book by voice",
    );
    return {
      results: calls.map((c) =>
        result(c.id, {
          ok: false,
          code: "NOT_CONFIGURED",
          say: `I can't book by voice right now. Please book online or call ${siteConfig.phone}.`,
        }),
      ),
    };
  }
  const userId = verifyPatientToken(vars.patientToken, now);
  if (!userId) {
    return {
      results: calls.map((c) =>
        result(c.id, {
          ok: false,
          code: "UNAUTHENTICATED",
          say: "I can't confirm who you are on this call. Please sign in to the patient portal and start the call from there.",
        }),
      ),
    };
  }

  const ctx = { db, userId, callerTimeZone: vars.callerTimeZone, now };
  const results = [];
  for (const call of calls) {
    try {
      const r = MUTATING_TOOLS.has(call.name as ToolName)
        ? await runToolOnce(db, { id: call.id, name: call.name, userId }, () =>
            runTool(call.name, call.args, ctx),
          )
        : await runTool(call.name, call.args, ctx);
      afterSuccess(call.name, r);
      results.push(result(call.id, r));
    } catch (error) {
      if (error instanceof AppError) {
        results.push(
          result(call.id, { ok: false, code: error.code, say: error.message }),
        );
        continue;
      }
      console.error(`[vapi] ${call.name} failed: ${describeForLog(error)}`);
      results.push(
        result(call.id, {
          ok: false,
          code: "INTERNAL",
          say: `Sorry, something went wrong on our side and nothing was changed. Please try again, or call ${siteConfig.phone}.`,
        }),
      );
    }
  }
  return { results };
}

/** The same emails as a web booking. Each email has its own idempotency key, so retries send one. */
function afterSuccess(name: string, r: ToolResult) {
  if (!r.ok || typeof r.appointmentId !== "string" || /already/.test(r.say))
    return;
  const id = r.appointmentId;
  if (name === "book_appointment")
    defer("voice booking emails", () => sendBookingEmails(id));
  if (name === "reschedule_appointment")
    defer("voice reschedule emails", async () => {
      const a = await prisma.appointment.findUnique({
        where: { id },
        select: { rescheduledFromId: true },
      });
      if (a?.rescheduledFromId)
        await sendRescheduleEmails(a.rescheduledFromId, id);
    });
  if (name === "cancel_appointment")
    defer("voice cancellation email", () => sendCancellationEmail(id));
}
