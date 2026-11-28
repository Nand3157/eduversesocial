import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ENCRYPTION_KEY } from "@/lib/meta-config";

export function createOAuthState(userId: string) {
  if (!ENCRYPTION_KEY || ENCRYPTION_KEY.length < 32) return null;
  const state = randomBytes(32).toString("base64url");
  const payload = `${state}.${userId}`;
  const signature = createHmac("sha256", ENCRYPTION_KEY).update(payload).digest("base64url");
  return { state, cookieValue: `${payload}.${signature}` };
}

export function verifyOAuthState(cookieValue: string | undefined, state: string | null, userId: string) {
  if (!ENCRYPTION_KEY || ENCRYPTION_KEY.length < 32 || !cookieValue || !state) return false;
  const [cookieState, cookieUserId, receivedSignature, extra] = cookieValue.split(".");
  if (extra !== undefined || cookieState !== state || cookieUserId !== userId || !receivedSignature) return false;
  const expected = createHmac("sha256", ENCRYPTION_KEY).update(`${cookieState}.${cookieUserId}`).digest();
  const received = Buffer.from(receivedSignature, "base64url");
  return received.length === expected.length && timingSafeEqual(received, expected);
}
