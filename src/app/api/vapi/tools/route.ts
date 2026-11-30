import { NextResponse } from "next/server";
import { handleVapiMessage } from "@/lib/voice/handler";
import { isVapiRequest } from "@/lib/voice/token";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Server URL for the Vapi assistant's tools (docs/VOICE_BOOKING.md). Vapi sends
 * `{ message: { type: "tool-calls", toolCallList, call } }` with header `x-vapi-secret`; we answer
 * `{ results: [{ toolCallId, result }] }`, where `result` is JSON whose `say` field the agent reads.
 */
export async function POST(request: Request) {
  if (!isVapiRequest(request.headers.get("x-vapi-secret"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  return NextResponse.json(await handleVapiMessage(body));
}
