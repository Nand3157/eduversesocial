import { describe, expect, it } from "vitest";
import {
  ANALYTICS_STALE_MS,
  FAILED_PUBLISH_WINDOW_MS,
  TOKEN_EXPIRING_SOON_MS,
  assessAccountHealth,
  stableHealthId,
  type HealthAccount
} from "@/lib/account-health";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-11-27T12:00:00.000Z");

function account(overrides: Partial<HealthAccount> = {}): HealthAccount {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    external_id: "17841400000000000",
    display_name: "EduVerse Studio",
    username: "eduverse",
    handle: "eduverse",
    platform: "instagram",
    status: "active",
    scopes: ["instagram_business_basic"],
    token_expires_at: null,
    ...overrides
  };
}

function assess(overrides: {
  accounts?: HealthAccount[];
  failedPosts?: Parameters<typeof assessAccountHealth>[0]["failedPosts"];
  lastSyncByAccount?: Map<string, string | null>;
} = {}) {
  return assessAccountHealth({
    workspaceId: WORKSPACE,
    accounts: overrides.accounts ?? [account()],
    failedPosts: overrides.failedPosts ?? [],
    lastSyncByAccount: overrides.lastSyncByAccount ?? new Map(),
    now: NOW
  });
}

describe("account health monitoring", () => {
  it("alerts critically when a Meta token has expired", () => {
    const issues = assess({ accounts: [account({ token_expires_at: "2026-11-20T00:00:00.000Z" })] });
    const expired = issues.find((issue) => issue.kind === "token_expired");
    expect(expired?.severity).toBe("critical");
    expect(expired?.needsReconnect).toBe(true);
    expect(expired?.body).toContain("2026-11-20");
    expect(issues.some((issue) => issue.kind === "token_expiring")).toBe(false);
  });

  it("warns ahead of expiry and stays quiet for a distant expiry", () => {
    const soon = new Date(NOW.getTime() + TOKEN_EXPIRING_SOON_MS / 2).toISOString();
    const warnings = assess({ accounts: [account({ token_expires_at: soon })] });
    expect(warnings.map((issue) => issue.kind)).toEqual(["token_expiring"]);
    expect(warnings[0]!.severity).toBe("warning");

    const far = new Date(NOW.getTime() + TOKEN_EXPIRING_SOON_MS * 4).toISOString();
    expect(assess({ accounts: [account({ token_expires_at: far })] })).toHaveLength(0);
  });

  it("alerts when permissions were withdrawn, by status or by missing scopes", () => {
    const revoked = assess({ accounts: [account({ status: "permission_required" })] });
    expect(revoked[0]).toMatchObject({ kind: "permission_changed", severity: "critical" });

    const page = account({
      platform: "facebook",
      scopes: ["pages_read_engagement"],
      display_name: "EduVerse Page",
      username: null
    });
    const downgraded = assess({ accounts: [page] });
    expect(downgraded.map((issue) => issue.kind)).toEqual(["permission_changed"]);
    expect(downgraded[0]!.severity).toBe("warning");
    expect(downgraded[0]!.body).toContain("read_insights");

    // Legacy rows that never recorded scopes are unknown, not revoked.
    expect(assess({ accounts: [account({ platform: "facebook", scopes: [] })] })).toHaveLength(0);

    // Every required grant present: no permission alert.
    expect(assess({ accounts: [account({ platform: "facebook", scopes: ["pages_read_engagement", "read_insights"] })] })).toHaveLength(0);
  });

  it("alerts when a scheduled publish failed recently, not for old failures", () => {
    const recent = new Date(NOW.getTime() - 60_000).toISOString();
    const issues = assess({
      failedPosts: [{ account_id: account().id, content: "Post", error: "Meta denied this request.", updated_at: recent }]
    });
    const failed = issues.find((issue) => issue.kind === "publishing_failed");
    expect(failed?.severity).toBe("critical");
    expect(failed?.body).toContain("Meta denied this request.");
    expect(failed?.actionHref).toBe("/dashboard/content");

    const old = new Date(NOW.getTime() - FAILED_PUBLISH_WINDOW_MS * 2).toISOString();
    const stale = assess({ failedPosts: [{ account_id: account().id, content: "Post", error: "x", updated_at: old }] });
    expect(stale.some((issue) => issue.kind === "publishing_failed")).toBe(false);
  });

  it("alerts when analytics stop syncing", () => {
    const staleSync = new Date(NOW.getTime() - ANALYTICS_STALE_MS * 2).toISOString();
    const issues = assess({ lastSyncByAccount: new Map([[account().id, staleSync]]) });
    expect(issues.map((issue) => issue.kind)).toEqual(["analytics_stalled"]);
    expect(issues[0]!.actionHref).toBe("/dashboard/analytics");

    const freshSync = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    expect(assess({ lastSyncByAccount: new Map([[account().id, freshSync]]) })).toHaveLength(0);
  });

  it("ignores disconnected accounts and reports no issues for a healthy workspace", () => {
    expect(assess({ accounts: [account({ status: "disconnected", token_expires_at: "2020-01-01T00:00:00.000Z" })] })).toHaveLength(0);
  });

  it("derives one stable notification id per workspace, kind, and account", () => {
    const first = stableHealthId(WORKSPACE, "token_expired", "acct-1");
    expect(first).toBe(stableHealthId(WORKSPACE, "token_expired", "acct-1"));
    expect(first).not.toBe(stableHealthId(WORKSPACE, "permission_changed", "acct-1"));
    expect(first).not.toBe(stableHealthId(WORKSPACE, "token_expired", "acct-2"));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const issue = assess({ accounts: [account({ status: "expired" })] })[0]!;
    expect(issue.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
