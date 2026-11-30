/**
 * Who a voice call books for. The /voice page (signed in with Clerk) signs a short-lived token for the
 * signed-in patient and hands it to Vapi as a call variable; Vapi sends it back with every tool call.
 * The tools endpoint also requires Vapi's server secret, so a token on its own books nothing, and a
 * token only ever lets a call act for the patient it was issued to.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const VERSION = "v1";
/** Long enough for any call, short enough that a leaked token soon stops working. */
export const PATIENT_TOKEN_TTL_SECONDS = 2 * 60 * 60;

export function voiceSecret(
  secret: string | undefined = process.env.VAPI_SERVER_SECRET,
): string | null {
  return secret && secret.length >= 16 ? secret : null;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`lumadent-voice-patient|${payload}`)
    .digest("base64url");
}

export function signPatientToken(
  userId: string,
  now: Date = new Date(),
  secret: string | null = voiceSecret(),
): string | null {
  if (!secret) return null;
  const exp = Math.floor(now.getTime() / 1000) + PATIENT_TOKEN_TTL_SECONDS;
  const payload = `${VERSION}.${userId}.${exp}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** The patient's user id, or null when the token is missing, forged, malformed or expired. */
export function verifyPatientToken(
  token: unknown,
  now: Date = new Date(),
  secret: string | null = voiceSecret(),
): string | null {
  if (!secret || typeof token !== "string" || token.length > 300) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const [, userId, expRaw, sig] = parts;
  if (!/^[a-z0-9]{10,40}$/i.test(userId) || !/^\d{9,11}$/.test(expRaw))
    return null;
  const expected = Buffer.from(sign(`${VERSION}.${userId}.${expRaw}`, secret));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    return null;
  if (Number(expRaw) * 1000 <= now.getTime()) return null;
  return userId;
}

/** Vapi's `x-vapi-secret` header, compared in constant time. Closed when no secret is configured. */
export function isVapiRequest(
  header: string | null,
  secret: string | null = voiceSecret(),
): boolean {
  if (!secret || !header) return false;
  const a = createHmac("sha256", "cmp").update(header).digest();
  const b = createHmac("sha256", "cmp").update(secret).digest();
  return timingSafeEqual(a, b);
}
