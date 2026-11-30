# Voice booking (Vapi)

The AI assistant on `/voice` can check free times, book, list, move and cancel visits. Every change goes
through the same booking service as the website (`src/lib/booking.ts`), and every sentence the assistant
reads back is built from the stored appointment row. What the caller hears is what is on the calendar.

## The flow

```
Patient (signed in, /voice)
  │  page signs a 2-hour patient token (HMAC, VAPI_SERVER_SECRET) for this patient only
  ▼
Vapi call  ── variableValues: { patientToken, callerTimeZone } ──┐
  │  the model calls a tool                                       │
  ▼                                                               │
POST /api/vapi/tools  (header x-vapi-secret)                      │
  src/app/api/vapi/tools/route.ts   → 401 without Vapi's secret   │
  src/lib/voice/handler.ts          → patient from the token ◄────┘, refuses if CLINIC_TIMEZONE unset
  src/lib/voice/idempotency.ts      → book/move/cancel run once per toolCall id (voice_tool_calls)
  src/lib/voice/tools.ts            → dates, names, phone checked; then:
  src/lib/booking.ts                → transaction + per-dentist lock + UNIQUE slotKey
  PostgreSQL appointments           ← the calendar (startsAt/endsAt in UTC)
  src/lib/voice/speech.ts           → read-back from the stored row, in the clinic's time zone
```

**Time zone: one source of truth.** `CLINIC_TIMEZONE` (IANA name, e.g. `Asia/Dhaka`), read once in
`src/config/site.ts`. Schedules are clinic wall-clock times; appointments are stored as UTC instants
computed from that zone (`src/lib/time.ts`); every label, email and read-back is formatted back in it. The
caller's own zone (from the browser) is used only to add "which is 8:00 PM your time". If `CLINIC_TIMEZONE`
is not set, voice booking refuses to run instead of booking in UTC.

## Setting it up

1. Environment (server): `VAPI_SERVER_SECRET` (16+ random characters, `openssl rand -hex 24`),
   `CLINIC_TIMEZONE`, optionally `CLINIC_BUFFER_MINUTES`. Apply the schema (`npm run db:push`), which
   adds the `voice_tool_calls` table.
2. Vapi dashboard → the assistant → **Tools**: add the five function tools below, each with
   **Server URL** `https://<your-site>/api/vapi/tools` and a **credential / secret** equal to
   `VAPI_SERVER_SECRET` (sent as `x-vapi-secret`). Keep Vapi's async option off: the assistant waits for
   the result.
3. Add the rules below to the assistant's system prompt.

### Tools

| Tool | Arguments | Notes |
|---|---|---|
| `check_availability` | `dentist` (name), `service`?, `date` | Up to 6 free starts with a `say` line each |
| `book_appointment` | `dentist`, `service`?, `date`, `time` (`HH:mm`), `patientName`, `patientPhone` | Exactly once per toolCall id; a repeat says "already booked" |
| `list_my_appointments` | none | Upcoming visits with their ids |
| `reschedule_appointment` | `appointmentId`, `date`, `time` | One transaction: never both visits, never neither |
| `cancel_appointment` | `appointmentId`, `reason`? | Frees the slot |

`date` is `YYYY-MM-DD` in the clinic's calendar, or `today` / `tomorrow` / a weekday name. "Next Friday"
is never guessed: the tool returns both possible dates and the assistant must ask.

JSON schema for `book_appointment` (the others follow the same pattern):

```json
{
  "type": "function",
  "function": {
    "name": "book_appointment",
    "description": "Book a visit. Only after the caller confirmed dentist, date and time read back from check_availability.",
    "parameters": {
      "type": "object",
      "properties": {
        "dentist": { "type": "string", "description": "Dentist's name as the caller said it" },
        "service": { "type": "string", "description": "Treatment name, if known" },
        "date": { "type": "string", "description": "YYYY-MM-DD in the clinic's calendar" },
        "time": { "type": "string", "description": "HH:mm, 24-hour, clinic time, one of the offered slots" },
        "patientName": { "type": "string" },
        "patientPhone": { "type": "string" }
      },
      "required": ["dentist", "date", "time", "patientName", "patientPhone"]
    }
  }
}
```

### Prompt rules for the assistant

- Every tool result is JSON with `ok` and `say`. **Read `say` to the caller as written**; never restate a
  date or time in your own words, and never say a visit is booked, moved or cancelled unless the result
  has `"ok": true`.
- Always call `check_availability` before `book_appointment`, and offer only the times it returned.
- If a result has `code` `AMBIGUOUS_DATE`, `MISSING_NAME`, `MISSING_PHONE` or similar, ask the question
  in `say` and call the tool again with the answer.
- On `SLOT_TAKEN`, offer the times in `slots` from that same result.
- Times are clinic time. If the caller is elsewhere, the `say` line already includes their local time.

## Tests

`npm run test:int` (needs Postgres; see `vitest.integration.config.mts`) runs the booking reliability
suite in `src/test/int/`: time zones and DST, double booking and retries, reschedule and cancel
atomicity, clinic rules and bad input. `npm test` covers the pure parts (`src/lib/__tests__/voice.test.ts`).
