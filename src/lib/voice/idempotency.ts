/**
 * Exactly-once tool calls. Vapi retries a tool call (same toolCall id) when our answer is slow or the
 * connection drops. The first attempt claims the id in `voice_tool_calls`; any repeat, sequential or
 * concurrent, gets the first attempt's stored result instead of running the tool again.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { AppError, isPrismaUniqueViolation } from "../errors";

export type ToolResult = { ok: boolean; say: string } & Record<string, unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runToolOnce(
  db: PrismaClient,
  call: { id: string; name: string; userId: string },
  run: () => Promise<ToolResult>,
  opts: { waitMs?: number; pollMs?: number } = {},
): Promise<ToolResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      await db.voiceToolCall.create({
        data: { id: call.id, name: call.name, userId: call.userId },
      });
      break; // claimed: this request runs the tool
    } catch (error) {
      if (!isPrismaUniqueViolation(error)) throw error;
      const first = await waitForFirstAttempt(db, call, opts);
      // The first attempt failed and released the claim: try to claim it ourselves (bounded).
      if (first === RELEASED && attempt < 2) continue;
      if (first === RELEASED)
        return {
          ok: false,
          code: "RETRY",
          say: "Sorry, that didn't go through. Please try that once more.",
        };
      return first;
    }
  }

  let result: ToolResult;
  try {
    result = await run();
  } catch (error) {
    // Unexpected failure (database down, bug): release the claim so Vapi's retry can run it again.
    await db.voiceToolCall
      .delete({ where: { id: call.id } })
      .catch(() => undefined);
    throw error;
  }
  await db.voiceToolCall.update({
    where: { id: call.id },
    data: { status: "DONE", result: result as Prisma.InputJsonValue },
  });
  return result;
}

const RELEASED = Symbol("released");

async function waitForFirstAttempt(
  db: PrismaClient,
  call: { id: string; name: string; userId: string },
  { waitMs = 10_000, pollMs = 150 }: { waitMs?: number; pollMs?: number },
): Promise<ToolResult | typeof RELEASED> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const row = await db.voiceToolCall.findUnique({ where: { id: call.id } });
    if (row && (row.userId !== call.userId || row.name !== call.name)) {
      throw new AppError("FORBIDDEN", "This tool call id was already used.");
    }
    if (row?.status === "DONE" && row.result) return row.result as ToolResult;
    if (!row) return RELEASED;
    if (Date.now() >= deadline) {
      return {
        ok: false,
        code: "IN_PROGRESS",
        say: "I'm still confirming that. Please give me a moment, then ask me to check your appointments; don't book again.",
      };
    }
    await sleep(pollMs);
  }
}
