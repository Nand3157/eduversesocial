// @vitest-environment jsdom
/**
 * End-to-end proof for account health alerts in the real app path:
 *  - rows are written to `public.notifications` with type "account_health"
 *    through the same query surface the page uses, and are readable back;
 *  - repeated checks do not duplicate, resolved issues are marked read;
 *  - the dashboard panel renders severity, account/platform, cause text and the
 *    Reconnect / Content / Analytics affordances from real-shaped data;
 *  - "All healthy" and the no-account hidden state render;
 *  - the page wires the health check + panel, and Reconnect targets the
 *    existing Meta connect modal listener in the app shell.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AccountHealthPanel } from "@/components/dashboard/account-health-panel";
import {
  assessAccountHealth,
  checkWorkspaceAccountHealth,
  runAccountHealthSweep,
  type AccountHealthReport,
  type HealthAccount
} from "@/lib/account-health";

// Token ciphertext is service-role-only, so the sweep reads it through a second
// client; the same fake db backs both surfaces.
const service = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/service", () => ({ createServiceClient: () => service.client }));

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_B = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const THREADS_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DAY = 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;

/** In-memory stand-in for the Supabase query surface account health uses. */
function fakeDb(tables: Record<string, Row[]>) {
  const store = tables;
  function from(table: string) {
    const rows = store[table] ?? (store[table] = []);
    return {
      select() {
        const filters: Array<(row: Row) => boolean> = [];
        let order: { col: string; asc: boolean } | null = null;
        let limit: number | null = null;
        const run = () => {
          let out = rows.filter((row) => filters.every((filter) => filter(row)));
          if (order) {
            const { col, asc } = order;
            out = [...out].sort((a, b) => String(a[col] ?? "").localeCompare(String(b[col] ?? "")) * (asc ? 1 : -1));
          }
          if (limit !== null) out = out.slice(0, limit);
          return out.map((row) => ({ ...row }));
        };
        const query = {
          eq(col: string, value: unknown) { filters.push((row) => row[col] === value); return query; },
          neq(col: string, value: unknown) { filters.push((row) => row[col] !== value); return query; },
          is(col: string, value: unknown) { filters.push((row) => (row[col] ?? null) === value); return query; },
          in(col: string, values: unknown[]) { filters.push((row) => values.includes(row[col])); return query; },
          order(col: string, options?: { ascending?: boolean }) { order = { col, asc: options?.ascending !== false }; return query; },
          limit(count: number) { limit = count; return query; },
          async maybeSingle() { return { data: run()[0] ?? null, error: null }; },
          then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
            return Promise.resolve({ data: run(), error: null }).then(resolve, reject);
          }
        };
        return query;
      },
      async upsert(payload: Row | Row[], options?: { onConflict?: string; ignoreDuplicates?: boolean }) {
        const list = Array.isArray(payload) ? payload : [payload];
        const key = options?.onConflict ?? "id";
        for (const row of list) {
          const existing = rows.find((candidate) => candidate[key] === row[key]);
          if (existing) {
            if (!options?.ignoreDuplicates) Object.assign(existing, row);
          } else {
            rows.push({ created_at: new Date().toISOString(), ...row });
          }
        }
        return { data: null, error: null };
      },
      update(patch: Row) {
        const filters: Array<(row: Row) => boolean> = [];
        const query = {
          eq(col: string, value: unknown) { filters.push((row) => row[col] === value); return query; },
          in(col: string, values: unknown[]) { filters.push((row) => values.includes(row[col])); return query; },
          then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
            const updated = rows.filter((row) => filters.every((filter) => filter(row)));
            updated.forEach((row) => Object.assign(row, patch));
            return Promise.resolve({ data: updated.map((row) => ({ ...row })), error: null }).then(resolve, reject);
          }
        };
        return query;
      }
    };
  }
  service.client = { from };
  return { from, tables: store };
}

function account(overrides: Partial<HealthAccount> = {}): HealthAccount {
  return {
    id: ACCOUNT_ID,
    external_id: "17841400000000000",
    display_name: "EduVerse Page",
    username: null,
    handle: "EduVerse Page",
    platform: "facebook",
    status: "active",
    scopes: ["pages_read_engagement", "read_insights"],
    token_expires_at: null,
    ...overrides
  };
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container = null;
  document.body.innerHTML = "";
});

async function renderPanel(report: AccountHealthReport) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AccountHealthPanel report={report} />);
  });
  return container;
}

describe("account health persistence through the notifications path", () => {
  it("writes one real notification per issue, dedupes repeats, and resolves cleared alerts", async () => {
    const now = new Date();
    const db = fakeDb({
      social_accounts: [
        { id: ACCOUNT_ID, workspace_id: WORKSPACE, external_id: "1784", display_name: "EduVerse Page", username: null, handle: "EduVerse Page", platform: "facebook", status: "active", scopes: ["pages_read_engagement", "read_insights"], token_expires_at: new Date(now.getTime() - DAY).toISOString() }
      ],
      scheduled_posts: [
        { id: "post-1", workspace_id: WORKSPACE, account_id: ACCOUNT_ID, status: "FAILED", content: "Lesson launch", error: "Meta denied this request. (Graph API #10)", updated_at: new Date(now.getTime() - 60 * 60 * 1000).toISOString() }
      ],
      analytics_cache: [
        { social_account_id: ACCOUNT_ID, updated_at: new Date(now.getTime() - 3 * DAY).toISOString() }
      ],
      notifications: []
    });
    const client = db as unknown as SupabaseClient;

    const first = await checkWorkspaceAccountHealth(client, WORKSPACE, now);
    expect(first.issues.map((issue) => issue.kind).sort()).toEqual(["analytics_stalled", "publishing_failed", "token_expired"]);

    const alerts = () => (db.tables.notifications as Row[]).filter((row) => row.type === "account_health");
    expect(alerts()).toHaveLength(3);
    expect(alerts().every((row) => row.workspace_id === WORKSPACE && row.read_at === null)).toBe(true);
    for (const issue of first.issues) {
      const stored = alerts().find((row) => row.id === issue.id);
      expect(stored?.title).toBe(issue.title);
      expect(stored?.body).toBe(issue.body);
    }
    const expiredRow = alerts().find((row) => String(row.title).startsWith("Reconnect"))!;
    expect(expiredRow.body).toContain("expired");
    expect(alerts().find((row) => String(row.title).includes("Publishing failed"))?.body).toContain("Graph API #10");

    // A repeat check (e.g. the cron sweep, or another tab) adds nothing.
    const second = await checkWorkspaceAccountHealth(client, WORKSPACE, now);
    expect(second.issues).toHaveLength(3);
    expect(alerts()).toHaveLength(3);

    // The notifications page reads the same rows back, newest first, type intact.
    const pageRead = await client
      .from("notifications")
      .select("id,type,title,body,read_at,created_at")
      .order("created_at", { ascending: false })
      .limit(50);
    expect((pageRead.data as Row[]).map((row) => row.type)).toEqual(["account_health", "account_health", "account_health"]);

    // Clear every issue: reconnected token, published retry, fresh sync.
    (db.tables.social_accounts[0] as Row).token_expires_at = new Date(now.getTime() + 60 * DAY).toISOString();
    (db.tables.scheduled_posts[0] as Row).status = "PUBLISHED";
    (db.tables.analytics_cache[0] as Row).updated_at = new Date(now.getTime() - 60_000).toISOString();

    const third = await checkWorkspaceAccountHealth(client, WORKSPACE, now);
    expect(third.issues).toHaveLength(0);
    expect(alerts().every((row) => Boolean(row.read_at))).toBe(true);
  });

  it("raises the same alerts from the cron sweep without any dashboard visit", async () => {
    const now = new Date();
    const db = fakeDb({
      social_accounts: [
        { id: ACCOUNT_ID, workspace_id: WORKSPACE, external_id: "1784", display_name: "EduVerse Page", username: null, handle: "EduVerse Page", platform: "facebook", status: "active", scopes: ["pages_read_engagement", "read_insights"], token_expires_at: new Date(now.getTime() - DAY).toISOString() },
        { id: THREADS_ID, workspace_id: WORKSPACE_B, external_id: "99", display_name: "Threads Studio", username: "threads_studio", handle: "threads_studio", platform: "threads", status: "active", scopes: ["threads_basic", "threads_content_publish", "threads_manage_insights"], token_expires_at: null }
      ],
      scheduled_posts: [],
      analytics_cache: [],
      notifications: []
    });
    const result = await runAccountHealthSweep(db as unknown as SupabaseClient, 25, { verifyTokens: async () => null });
    expect(result.workspaces).toBe(2);
    expect(result.issues).toBe(1);
    const alerts = (db.tables.notifications as Row[]).filter((row) => row.type === "account_health");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.workspace_id).toBe(WORKSPACE);
    expect(String(alerts[0]!.title)).toBe("Reconnect EduVerse Page");
  });
});

/**
 * One test per monitored condition, end to end through the real code path:
 * stored facts -> assessment -> persisted notification -> panel wording. Each
 * test then removes the cause and proves the alert goes quiet and resolves.
 */
describe("one distinct alert per monitored condition", () => {
  const NOW = new Date("2026-11-27T12:00:00.000Z");
  const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000).toISOString();
  const daysAhead = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString();

  function dbWith(rows: { social_accounts?: Row[]; scheduled_posts?: Row[]; analytics_cache?: Row[]; notifications?: Row[] }) {
    return fakeDb({
      social_accounts: rows.social_accounts ?? [],
      scheduled_posts: rows.scheduled_posts ?? [],
      analytics_cache: rows.analytics_cache ?? [],
      notifications: rows.notifications ?? []
    });
  }
  const alerts = (db: ReturnType<typeof dbWith>) => ((db.tables.notifications ?? []) as Row[]).filter((row) => row.type === "account_health");
  const client = (db: ReturnType<typeof dbWith>) => db as unknown as SupabaseClient;

  it("alerts when a Meta token expired, and stays quiet before it does", async () => {
    const db = dbWith({ social_accounts: [{ ...account(), workspace_id: WORKSPACE, token_expires_at: hoursAgo(1) }] });
    const report = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["token_expired"]);
    const [alert] = alerts(db);
    expect(alert?.title).toBe("Reconnect EduVerse Page");
    expect(String(alert?.body)).toContain("expired");
    const text = (await renderPanel(report)).textContent ?? "";
    expect(text).toContain("CRITICAL · TOKEN EXPIRED · FACEBOOK");

    (db.tables.social_accounts[0] as Row).token_expires_at = daysAhead(60);
    const quiet = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(quiet.issues).toEqual([]);
    expect(alerts(db).every((row) => Boolean(row.read_at))).toBe(true);
  });

  it("alerts when Meta permissions changed, and stays quiet when every grant is present", async () => {
    const db = dbWith({ social_accounts: [{ ...account(), workspace_id: WORKSPACE, status: "permission_required" }] });
    const report = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["permission_changed"]);
    const [alert] = alerts(db);
    expect(alert?.title).toBe("EduVerse Page permissions changed");
    expect(String(alert?.body)).toContain("Meta no longer grants this account");
    const text = (await renderPanel(report)).textContent ?? "";
    expect(text).toContain("CRITICAL · PERMISSIONS CHANGED · FACEBOOK");

    (db.tables.social_accounts[0] as Row).status = "active";
    const quiet = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(quiet.issues).toEqual([]);
    expect(alerts(db).every((row) => Boolean(row.read_at))).toBe(true);
  });

  it("alerts when publishing failed, and stays quiet once the post publishes", async () => {
    const db = dbWith({
      social_accounts: [{ ...account(), workspace_id: WORKSPACE }],
      scheduled_posts: [{ account_id: ACCOUNT_ID, workspace_id: WORKSPACE, status: "FAILED", content: "Lesson launch", error: "Meta denied this request.", updated_at: hoursAgo(1) }]
    });
    const report = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["publishing_failed"]);
    const [alert] = alerts(db);
    expect(alert?.title).toBe("Publishing failed for EduVerse Page");
    expect(String(alert?.body)).toContain("Meta denied this request.");
    const text = (await renderPanel(report)).textContent ?? "";
    expect(text).toContain("CRITICAL · PUBLISHING FAILED · FACEBOOK");

    (db.tables.scheduled_posts[0] as Row).status = "PUBLISHED";
    const quiet = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(quiet.issues).toEqual([]);
    expect(alerts(db).every((row) => Boolean(row.read_at))).toBe(true);
  });

  it("alerts when analytics stopped syncing, and stays quiet while they are fresh", async () => {
    const db = dbWith({
      social_accounts: [{ ...account(), workspace_id: WORKSPACE }],
      analytics_cache: [{ social_account_id: ACCOUNT_ID, updated_at: hoursAgo(72) }]
    });
    const report = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["analytics_stalled"]);
    const [alert] = alerts(db);
    expect(alert?.title).toBe("Analytics stopped syncing for EduVerse Page");
    expect(String(alert?.body)).toContain("72 hours ago");
    const text = (await renderPanel(report)).textContent ?? "";
    expect(text).toContain("WARNING · ANALYTICS NOT SYNCING · FACEBOOK");

    (db.tables.analytics_cache[0] as Row).updated_at = hoursAgo(1);
    const quiet = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(quiet.issues).toEqual([]);
    expect(alerts(db).every((row) => Boolean(row.read_at))).toBe(true);
  });

  it("verifies unexpiring tokens on the sweep and alerts when Meta revoked one", async () => {
    const db = dbWith({ social_accounts: [{ ...account(), workspace_id: WORKSPACE, token_expires_at: null, encrypted_token: "enc" }] });
    const result = await runAccountHealthSweep(client(db), 25, { verifyTokens: async () => ({ valid: false }) });
    expect(result).toEqual({ workspaces: 1, issues: 1 });
    // The account is now stored as expired, so later checks alert without Meta.
    expect((db.tables.social_accounts[0] as Row).status).toBe("expired");
    expect(alerts(db)[0]?.title).toBe("Reconnect EduVerse Page");
  });

  it("leaves unexpiring tokens alone when Meta cannot confirm them", async () => {
    const db = dbWith({ social_accounts: [{ ...account(), workspace_id: WORKSPACE, token_expires_at: null, encrypted_token: "enc" }] });
    const result = await runAccountHealthSweep(client(db), 25, { verifyTokens: async () => null });
    expect(result).toEqual({ workspaces: 1, issues: 0 });
    expect((db.tables.social_accounts[0] as Row).status).toBe("active");
    expect(alerts(db)).toHaveLength(0);
  });

  it("resolves stored alerts after the last account is disconnected", async () => {
    const db = dbWith({
      social_accounts: [{ ...account(), workspace_id: WORKSPACE, status: "disconnected" }],
      notifications: [{
        id: "33333333-3333-4333-8333-333333333333",
        workspace_id: WORKSPACE,
        type: "account_health",
        title: "Reconnect EduVerse Page",
        body: "The Meta access token for EduVerse Page expired.",
        read_at: null,
        created_at: hoursAgo(30)
      }]
    });
    const report = await checkWorkspaceAccountHealth(client(db), WORKSPACE, NOW);
    expect(report).toMatchObject({ accountsChecked: 0, issues: [] });
    expect(alerts(db).every((row) => Boolean(row.read_at))).toBe(true);
  });
});

describe("account health panel rendering", () => {
  function reportForNow(): AccountHealthReport {
    const now = new Date();
    const accounts = [
      account({ token_expires_at: new Date(now.getTime() - DAY).toISOString() }),
      account({ id: THREADS_ID, external_id: "99", display_name: "Threads Studio", username: "threads_studio", platform: "threads", status: "permission_required", scopes: ["threads_basic", "threads_content_publish", "threads_manage_insights"], token_expires_at: null })
    ];
    const issues = assessAccountHealth({
      workspaceId: WORKSPACE,
      accounts,
      failedPosts: [{ account_id: ACCOUNT_ID, content: "Lesson launch", error: "Meta denied this request. (Graph API #10)", updated_at: new Date(now.getTime() - 60_000).toISOString() }],
      lastSyncByAccount: new Map([[ACCOUNT_ID, new Date(now.getTime() - 3 * DAY).toISOString()]]),
      now
    });
    return { checkedAt: now.toISOString(), accountsChecked: 2, issues };
  }

  it("shows severity, account, platform, cause text, and the right affordances", async () => {
    const element = await renderPanel(reportForNow());
    const text = element.textContent ?? "";

    // Summary counts: 4 issues, 3 critical.
    expect(text).toContain("4 OPEN");
    expect(text).toContain("3 CRITICAL");
    // Severity + kind + platform are all visible (not color-only).
    expect(text).toContain("CRITICAL · TOKEN EXPIRED · FACEBOOK");
    expect(text).toContain("WARNING · ANALYTICS NOT SYNCING · FACEBOOK");
    expect(text).toContain("CRITICAL · PUBLISHING FAILED · FACEBOOK");
    expect(text).toContain("CRITICAL · PERMISSIONS CHANGED · THREADS");
    // Account labels.
    expect(text).toContain("EduVerse Page");
    expect(text).toContain("Threads Studio");
    // Plain-language cause text, including the last Meta error.
    expect(text).toContain("expired");
    expect(text).toContain("Graph API #10");
    expect(text).toContain("Meta no longer grants this account");

    // Reconnect for token/permission issues (one per affected account).
    const reconnectButtons = Array.from(element.querySelectorAll("button")).filter((button) => button.textContent === "Reconnect");
    expect(reconnectButtons).toHaveLength(2);

    // Links for publish/sync issues.
    const links = Array.from(element.querySelectorAll("a")).map((link) => ({ text: link.textContent, href: link.getAttribute("href") }));
    expect(links).toEqual(expect.arrayContaining([
      { text: "Review posts", href: "/dashboard/content" },
      { text: "Open analytics", href: "/dashboard/analytics" }
    ]));

    // Reconnect opens the existing Meta connect modal through the app shell event.
    let opened = 0;
    const listener = () => { opened += 1; };
    window.addEventListener("eduverse:open-meta-connect", listener);
    await act(async () => {
      reconnectButtons[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    window.removeEventListener("eduverse:open-meta-connect", listener);
    expect(opened).toBe(1);
  });

  it("renders the all-healthy state for connected accounts with no issues", async () => {
    const element = await renderPanel({ checkedAt: new Date().toISOString(), accountsChecked: 2, issues: [] });
    const text = element.textContent ?? "";
    expect(text).toContain("ALL HEALTHY");
    expect(text).toContain("All connected Meta accounts");
    expect(element.querySelectorAll("button")).toHaveLength(0);
    expect(element.querySelectorAll("a")).toHaveLength(0);
  });

  it("stays hidden when no Meta account is connected", async () => {
    const element = await renderPanel({ checkedAt: new Date().toISOString(), accountsChecked: 0, issues: [] });
    expect(element.innerHTML).toBe("");
  });

  it("wires the check and panel into /dashboard/notifications and keeps Reconnect on the shell listener", () => {
    const page = readFileSync("app/dashboard/notifications/page.tsx", "utf8");
    expect(page).toContain("checkWorkspaceAccountHealth");
    expect(page).toContain("<AccountHealthPanel report={health} />");
    expect(page).toContain('.from("workspace_members")');
    const shell = readFileSync("components/dashboard/app-shell.tsx", "utf8");
    expect(shell).toContain('"eduverse:open-meta-connect"');
  });
});
