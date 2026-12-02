import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { mapLimit } from "@/lib/async";
import { logger } from "@/lib/logger";
import { THREADS_REQUIRED_PERMISSIONS } from "@/lib/meta-config";
import { createMetaTokenVerifier } from "@/lib/meta-token-verify";
import { loadAccountTokens } from "@/lib/social-tokens";

/**
 * Account health monitoring.
 *
 * The product depends on Meta access that can lapse silently: tokens expire,
 * Page permissions are withdrawn, a scheduled publish fails after its retry
 * budget, or insights simply stop arriving. Each of those leaves evidence in a
 * table this module already owns, so health is derived from stored facts —
 * never invented:
 *
 *   token expiry / permission loss -> social_accounts (token_expires_at, status, scopes)
 *   publishing failures            -> scheduled_posts (status = FAILED)
 *   analytics sync freshness       -> analytics_cache (updated_at per account)
 *
 * Facebook Page tokens carry no expiry, so the cron sweep additionally asks
 * Meta's /debug_token whether each such token is still valid and records a
 * revoked one as `status = expired` — the same evidence the date check uses.
 *
 * Detected issues are written to `public.notifications` with stable ids so a
 * check can run on every visit and on the daily cron without duplicating alerts.
 * Issues that clear are marked read, which resolves the alert in the inbox.
 */

export type AccountHealthKind =
  | "token_expired"
  | "token_expiring"
  | "permission_changed"
  | "publishing_failed"
  | "analytics_stalled";

export type AccountHealthSeverity = "critical" | "warning";

export type AccountHealthIssue = {
  /** Stable UUID derived from workspace + kind + account, used as the notification id. */
  id: string;
  kind: AccountHealthKind;
  severity: AccountHealthSeverity;
  accountId: string;
  accountLabel: string;
  platform: string;
  title: string;
  body: string;
  /** Where the user goes to fix it. Reconnect issues open the Meta connect modal instead. */
  actionHref: string;
  actionLabel: string;
  /** True when the fix is re-running the Meta OAuth flow. */
  needsReconnect: boolean;
};

export type AccountHealthReport = {
  checkedAt: string;
  accountsChecked: number;
  issues: AccountHealthIssue[];
};

export type HealthAccount = {
  id: string;
  external_id: string | null;
  display_name: string | null;
  username: string | null;
  handle: string | null;
  platform: string;
  status: string;
  scopes: string[] | null;
  token_expires_at: string | null;
  /** Only selected for token verification; never rendered. */
  encrypted_token?: string | null;
};

/**
 * Asks Meta whether a stored token is still accepted. `null` means "could not
 * tell" and must never be treated as a revocation.
 */
export type TokenVerifier = (encryptedToken: string) => Promise<{ valid: boolean } | null>;

export type HealthFailedPost = {
  account_id: string;
  content: string | null;
  error: string | null;
  updated_at: string | null;
};

/** Warn a week ahead so a reconnect can happen before publishing breaks. */
export const TOKEN_EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;
/** The analytics cache is written per day; two missed days means syncing stopped. */
export const ANALYTICS_STALE_MS = 48 * 60 * 60 * 1000;
/** Older failures are history, not an active problem worth an alert. */
export const FAILED_PUBLISH_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const REQUIRED_SCOPES: Record<string, readonly string[]> = {
  facebook: ["pages_read_engagement", "read_insights"],
  threads: THREADS_REQUIRED_PERMISSIONS
};

/** UUIDv5-style id so the same problem always maps to the same notification row. */
export function stableHealthId(workspaceId: string, kind: AccountHealthKind, accountId: string) {
  const hex = createHash("sha256").update(`${workspaceId}:account_health:${kind}:${accountId}`).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export function accountHealthLabel(account: Pick<HealthAccount, "display_name" | "username" | "handle" | "external_id">) {
  if (account.display_name) return account.display_name;
  if (account.username) return `@${account.username}`;
  return account.handle || account.external_id || "Connected account";
}

function isoDate(value: string | null | undefined) {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
}

function missingScopes(account: HealthAccount) {
  const required = REQUIRED_SCOPES[account.platform];
  // Legacy rows predate scope recording; an empty list is unknown, not revoked.
  if (!required || !account.scopes?.length) return [];
  return required.filter((scope) => !account.scopes!.includes(scope));
}

function plural(count: number, singular: string) {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

const SEVERITY_ORDER: Record<AccountHealthSeverity, number> = { critical: 0, warning: 1 };

/**
 * Turns stored account/publishing/analytics facts into a sorted list of issues.
 * Pure and deterministic so the rules can be exercised without a database.
 */
export function assessAccountHealth(input: {
  workspaceId: string;
  accounts: HealthAccount[];
  failedPosts?: HealthFailedPost[];
  lastSyncByAccount?: Map<string, string | null>;
  now?: Date;
}): AccountHealthIssue[] {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const failedPosts = input.failedPosts ?? [];
  const issues: AccountHealthIssue[] = [];

  for (const account of input.accounts) {
    if (account.status === "disconnected") continue;
    const label = accountHealthLabel(account);
    const issue = (kind: AccountHealthKind, severity: AccountHealthSeverity, title: string, body: string, actionLabel: string, needsReconnect: boolean, actionHref = "/dashboard/analytics") => {
      issues.push({
        id: stableHealthId(input.workspaceId, kind, account.id),
        kind,
        severity,
        accountId: account.id,
        accountLabel: label,
        platform: account.platform,
        title,
        body,
        actionHref,
        actionLabel,
        needsReconnect
      });
    };

    const expiresAt = account.token_expires_at ? Date.parse(account.token_expires_at) : NaN;
    const hasExpiry = Number.isFinite(expiresAt);
    const expiryDate = isoDate(account.token_expires_at);

    if (account.status === "expired" || (hasExpiry && expiresAt <= nowMs)) {
      issue(
        "token_expired",
        "critical",
        `Reconnect ${label}`,
        `The Meta access token for ${label} expired${expiryDate ? ` on ${expiryDate}` : ""}. Analytics will not refresh and scheduled posts will fail until the account is reconnected.`,
        "Reconnect",
        true
      );
    } else if (hasExpiry && expiresAt - nowMs <= TOKEN_EXPIRING_SOON_MS) {
      const days = Math.max(1, Math.ceil((expiresAt - nowMs) / (24 * 60 * 60 * 1000)));
      issue(
        "token_expiring",
        "warning",
        `${label} token expires soon`,
        `The Meta access token for ${label} expires${expiryDate ? ` on ${expiryDate}` : ""} (${plural(days, "day")}). Reconnect now so scheduled posts are not interrupted.`,
        "Reconnect",
        true
      );
    }

    if (account.status === "permission_required") {
      issue(
        "permission_changed",
        "critical",
        `${label} permissions changed`,
        `Meta no longer grants this account the access EduVerse needs, so analytics and publishing are blocked. Reconnect and approve the requested permissions to restore it.`,
        "Reconnect",
        true
      );
    } else {
      const missing = missingScopes(account);
      if (missing.length) {
        issue(
          "permission_changed",
          "warning",
          `${label} is missing permissions`,
          `Meta reports that ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} no longer granted for ${label}. Some analytics and publishing actions will fail until the account is reconnected.`,
          "Reconnect",
          true
        );
      }
    }

    const accountFailures = failedPosts.filter((post) => {
      if (post.account_id !== account.id) return false;
      const updated = post.updated_at ? Date.parse(post.updated_at) : NaN;
      return Number.isFinite(updated) ? nowMs - updated <= FAILED_PUBLISH_WINDOW_MS : true;
    });
    if (accountFailures.length) {
      const lastError = accountFailures.find((post) => post.error)?.error?.trim();
      issue(
        "publishing_failed",
        "critical",
        `Publishing failed for ${label}`,
        `${plural(accountFailures.length, "scheduled post")} could not be published to ${label}${lastError ? `: ${lastError}` : "."} Review the failed posts and reconnect the account if its token or permissions lapsed.`,
        "Review posts",
        false,
        "/dashboard/content"
      );
    }

    const lastSync = input.lastSyncByAccount?.get(account.id) ?? null;
    const lastSyncMs = lastSync ? Date.parse(lastSync) : NaN;
    if (account.status === "active" && Number.isFinite(lastSyncMs) && nowMs - lastSyncMs > ANALYTICS_STALE_MS) {
      const hours = Math.floor((nowMs - lastSyncMs) / (60 * 60 * 1000));
      issue(
        "analytics_stalled",
        "warning",
        `Analytics stopped syncing for ${label}`,
        `The last successful sync for ${label} was ${plural(hours, "hour")} ago${isoDate(lastSync) ? ` (${isoDate(lastSync)})` : ""}. Refresh analytics; if it keeps failing, reconnect the account.`,
        "Open analytics",
        false
      );
    }
  }

  return issues.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.accountLabel.localeCompare(b.accountLabel) || a.kind.localeCompare(b.kind));
}

/**
 * Marks unread health alerts read once their issue no longer applies. Shared by
 * the normal check and the "nothing connected" path so both clear the inbox.
 */
async function resolveClearedAlerts(supabase: SupabaseClient, workspaceId: string, liveIds: Set<string>, checkedAt: string) {
  const { data: openAlerts, error } = await supabase
    .from("notifications")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("type", "account_health")
    .is("read_at", null);
  if (error) {
    logger.warn("account_health_notification_scan_failed", { workspaceId, reason: error.message });
    return;
  }
  const resolvedIds = ((openAlerts ?? []) as Array<{ id: string }>).map((row) => row.id).filter((id) => !liveIds.has(id));
  if (!resolvedIds.length) return;
  const { error: updateError } = await supabase.from("notifications").update({ read_at: checkedAt }).in("id", resolvedIds);
  if (updateError) logger.warn("account_health_notification_resolve_failed", { workspaceId, reason: updateError.message });
}

/**
 * Loads a workspace's stored account facts, records new health alerts as
 * notifications, resolves alerts whose issue has cleared, and returns the
 * current report. Safe to call on every notifications visit.
 */
export async function checkWorkspaceAccountHealth(
  supabase: SupabaseClient,
  workspaceId: string,
  now = new Date(),
  options: { verifyTokens?: TokenVerifier } = {}
): Promise<AccountHealthReport> {
  const { data: rows, error: accountsError } = await supabase
    .from("social_accounts")
    .select("id,external_id,display_name,username,handle,platform,status,scopes,token_expires_at")
    .eq("workspace_id", workspaceId)
    .neq("status", "disconnected");
  if (accountsError) throw new Error(accountsError.message);
  const accounts = (rows ?? []) as HealthAccount[];
  const checkedAt = now.toISOString();
  if (!accounts.length) {
    // Nothing is connected any more, so every stored health alert is stale.
    // Resolve them here too: otherwise a workspace that disconnects its last
    // account keeps unread health alerts in the inbox forever.
    await resolveClearedAlerts(supabase, workspaceId, new Set(), checkedAt);
    return { checkedAt, accountsChecked: 0, issues: [] };
  }

  // Tokens without a recorded expiry (Facebook Page tokens) can only be proven
  // expired by asking Meta. This runs on the cron sweep only: it costs a Graph
  // call per such account, so a dashboard visit must not pay for it.
  const verify = options.verifyTokens;
  if (verify) {
    const unverified = accounts.filter((account) => account.status === "active" && !account.token_expires_at);
    if (unverified.length) {
      // Ciphertext is service-role-only (migration 20261110120000).
      const storedTokens = await loadAccountTokens(workspaceId, unverified.map((account) => account.id));
      const verdicts = await mapLimit(unverified, 3, async (account) => {
        const encryptedToken = storedTokens.get(account.id);
        if (!encryptedToken) return { account, verdict: null };
        const verdict = await verify(encryptedToken).catch(() => null);
        return { account, verdict };
      });
      const revoked = verdicts.filter((entry) => entry.verdict?.valid === false).map((entry) => entry.account);
      if (revoked.length) {
        const { error } = await supabase.from("social_accounts").update({ status: "expired" }).in("id", revoked.map((account) => account.id));
        if (error) logger.warn("account_health_token_status_write_failed", { workspaceId, reason: error.message });
        // Reflect the write in memory so this same check raises the alert now.
        else revoked.forEach((account) => { account.status = "expired"; });
      }
    }
  }

  const accountIds = accounts.map((account) => account.id);
  const [failedResult, cacheResult] = await Promise.all([
    supabase
      .from("scheduled_posts")
      .select("account_id,content,error,updated_at")
      .eq("workspace_id", workspaceId)
      .eq("status", "FAILED")
      .order("updated_at", { ascending: false })
      .limit(50),
    supabase
      .from("analytics_cache")
      .select("social_account_id,updated_at")
      .in("social_account_id", accountIds)
      .order("updated_at", { ascending: false })
  ]);
  if (failedResult.error) logger.warn("account_health_failed_posts_read_failed", { workspaceId, reason: failedResult.error.message });
  if (cacheResult.error) logger.warn("account_health_cache_read_failed", { workspaceId, reason: cacheResult.error.message });

  const lastSyncByAccount = new Map<string, string | null>();
  for (const row of (cacheResult.data ?? []) as Array<{ social_account_id: string; updated_at: string }>) {
    if (!lastSyncByAccount.has(row.social_account_id)) lastSyncByAccount.set(row.social_account_id, row.updated_at);
  }

  const issues = assessAccountHealth({
    workspaceId,
    accounts,
    failedPosts: (failedResult.data ?? []) as HealthFailedPost[],
    lastSyncByAccount,
    now
  });

  if (issues.length) {
    const { error } = await supabase.from("notifications").upsert(
      issues.map((issue) => ({
        id: issue.id,
        workspace_id: workspaceId,
        type: "account_health",
        title: issue.title,
        body: issue.body,
        read_at: null,
        updated_at: checkedAt
      })),
      { onConflict: "id", ignoreDuplicates: true }
    );
    if (error) logger.warn("account_health_notification_write_failed", { workspaceId, reason: error.message });
  }

  // Clear alerts whose underlying issue no longer applies (reconnected token,
  // published retry, fresh sync). Only unread health alerts are touched.
  await resolveClearedAlerts(supabase, workspaceId, new Set(issues.map((issue) => issue.id)), checkedAt);

  return { checkedAt, accountsChecked: accounts.length, issues };
}

/**
 * Cron-side sweep: checks every workspace that still has connected accounts so
 * alerts appear even when nobody opens the dashboard. Service-role only.
 */
export async function runAccountHealthSweep(
  supabase: SupabaseClient,
  maxWorkspaces = 25,
  options: { verifyTokens?: TokenVerifier } = {}
) {
  // Verify unexpiring tokens here (the only place with a service-role budget);
  // a caller can inject its own verifier, including one that skips the call.
  const verifyTokens = options.verifyTokens ?? createMetaTokenVerifier();
  const { data, error } = await supabase
    .from("social_accounts")
    .select("workspace_id")
    .neq("status", "disconnected")
    .limit(500);
  if (error) {
    logger.warn("account_health_sweep_read_failed", { reason: error.message });
    return { workspaces: 0, issues: 0 };
  }
  const workspaceIds = [...new Set(((data ?? []) as Array<{ workspace_id: string }>).map((row) => row.workspace_id))].slice(0, maxWorkspaces);
  // Each check is a handful of small queries; a bounded fan-out keeps the daily
  // cron well inside its function budget without bursting the database.
  const counts = await mapLimit(workspaceIds, 3, async (workspaceId) => {
    try {
      const report = await checkWorkspaceAccountHealth(supabase, workspaceId, undefined, { verifyTokens });
      return report.issues.length;
    } catch (cause) {
      logger.warn("account_health_check_failed", { workspaceId, reason: cause instanceof Error ? cause.message : "unknown" });
      return 0;
    }
  });
  return { workspaces: workspaceIds.length, issues: counts.reduce((total, count) => total + count, 0) };
}
