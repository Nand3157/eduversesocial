import { logger } from "@/lib/logger";
import { createServiceClient } from "@/lib/supabase/service";

/**
 * Loads Meta access-token ciphertext for a known set of workspace accounts.
 *
 * `social_accounts.encrypted_token` is not selectable by authenticated clients
 * (see migration 20261110120000): reading it requires the service role. Callers
 * must pass a workspace id that they already resolved from the signed-in user's
 * membership, and the query is filtered by that workspace so a service-role read
 * can never widen past the tenant.
 *
 * Returns an empty map when the service role is not configured or the read
 * fails, which callers treat as "no stored token" rather than a fatal error.
 */
export async function loadAccountTokens(
  workspaceId: string,
  accountIds: string[]
): Promise<Map<string, string | null>> {
  const tokens = new Map<string, string | null>();
  if (!workspaceId || accountIds.length === 0) return tokens;

  const service = createServiceClient();
  if (!service) {
    logger.warn("account_token_read_unavailable", { reason: "SUPABASE_SERVICE_ROLE_KEY is not configured" });
    return tokens;
  }

  const { data, error } = await service
    .from("social_accounts")
    .select("id,encrypted_token")
    .eq("workspace_id", workspaceId)
    .in("id", accountIds);

  if (error) {
    logger.warn("account_token_read_failed", { reason: error.message });
    return tokens;
  }

  for (const row of (data ?? []) as Array<{ id: string; encrypted_token: string | null }>) {
    tokens.set(row.id, row.encrypted_token);
  }
  return tokens;
}
