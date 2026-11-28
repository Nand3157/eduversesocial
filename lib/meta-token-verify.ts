import { decrypt } from "@/lib/crypto";
import { logger } from "@/lib/logger";
import { META_APP_ID, META_APP_SECRET, META_GRAPH_VERSION } from "@/lib/meta-config";
import type { TokenVerifier } from "@/lib/account-health";

/**
 * Meta token verification for accounts whose token has no recorded expiry.
 *
 * Facebook Page tokens from the standard OAuth flow carry no `expires_in`, so
 * they are stored with `token_expires_at = null` and the clock-based expiry
 * check in `lib/account-health` can never fire for them. Meta still invalidates
 * those tokens (password change, Page role removed, app restriction), and the
 * only way to learn that before a publish fails is `/debug_token`, which reports
 * `is_valid` for a token the app owns.
 *
 * Every failure path returns `null` — "unknown", never "revoked" — so a Meta
 * outage, a bad response, or missing app credentials can never mark healthy
 * accounts as expired.
 */
export function createMetaTokenVerifier(
  fetchImpl: typeof fetch = fetch,
  credentials: { appId?: string; appSecret?: string } = { appId: META_APP_ID, appSecret: META_APP_SECRET }
): TokenVerifier {
  const { appId, appSecret } = credentials;
  // Without app credentials there is nothing to ask Meta with; skip entirely.
  if (!appId || !appSecret) return async () => null;
  const appToken = `${appId}|${appSecret}`;

  return async (encryptedToken) => {
    let token: string;
    try {
      token = decrypt(encryptedToken);
    } catch {
      // An unreadable ciphertext is a key problem, not proof of revocation.
      return null;
    }
    try {
      const url = new URL(`https://graph.facebook.com/${META_GRAPH_VERSION}/debug_token`);
      url.searchParams.set("input_token", token);
      url.searchParams.set("access_token", appToken);
      const response = await fetchImpl(url, { cache: "no-store", signal: AbortSignal.timeout(8_000) } as RequestInit);
      if (!response.ok) {
        logger.warn("meta_token_verify_unavailable", { status: response.status });
        return null;
      }
      const body = await response.json() as { data?: { is_valid?: boolean } };
      if (typeof body.data?.is_valid !== "boolean") return null;
      return { valid: body.data.is_valid };
    } catch (cause) {
      logger.warn("meta_token_verify_failed", { reason: cause instanceof Error ? cause.message : "unknown" });
      return null;
    }
  };
}
