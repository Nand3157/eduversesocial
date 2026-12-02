/**
 * A rejected immediate (publish-now) attempt must become the same stored fact
 * the scheduled path writes — a FAILED `scheduled_posts` row — so account
 * health monitoring raises its publish-failure alert on the next check. A
 * successful immediate publish must record nothing, and the API response must
 * keep returning its inline error unchanged.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { MetaError } from "@/lib/meta-errors";

const USER_ID = "99999999-9999-4999-8999-999999999999";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

// Token ciphertext moved behind the service role, so the publish route reads it
// through a separate client; the fake db below backs both surfaces.
const service = vi.hoisted(() => ({ client: null as unknown }));

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  publishToPlatform: vi.fn(),
  checkRateLimit: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));
vi.mock("@/lib/supabase/service", () => ({ createServiceClient: () => service.client }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/crypto", () => ({ decrypt: () => "plain-token", encrypt: (value: string) => `enc:${value}` }));
vi.mock("@/lib/social-publisher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/social-publisher")>();
  return { ...actual, publishToPlatform: mocks.publishToPlatform };
});

type Row = Record<string, unknown>;

/** In-memory stand-in for the Supabase query surface both paths touch. */
function fakeDb(tables: Record<string, Row[]>) {
  const store = tables;
  function from(table: string) {
    const rows = store[table] ?? (store[table] = []);
    const select = () => {
      const filters: Array<(row: Row) => boolean> = [];
      let limit: number | null = null;
      const run = () => {
        let out = rows.filter((row) => filters.every((filter) => filter(row)));
        if (limit !== null) out = out.slice(0, limit);
        return out.map((row) => ({ ...row }));
      };
      const query = {
        eq(col: string, value: unknown) { filters.push((row) => row[col] === value); return query; },
        neq(col: string, value: unknown) { filters.push((row) => row[col] !== value); return query; },
        is(col: string, value: unknown) { filters.push((row) => (row[col] ?? null) === value); return query; },
        in(col: string, values: unknown[]) { filters.push((row) => values.includes(row[col])); return query; },
        gte() { return query; },
        lt() { return query; },
        lte() { return query; },
        order() { return query; },
        limit(count: number) { limit = count; return query; },
        async maybeSingle() { return { data: run()[0] ?? null, error: null }; },
        async single() { return { data: run()[0] ?? null, error: null }; },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve({ data: run(), error: null }).then(resolve, reject);
        }
      };
      return query;
    };
    return {
      select,
      async insert(payload: Row | Row[]) {
        const list = Array.isArray(payload) ? payload : [payload];
        for (const row of list) {
          const now = new Date().toISOString();
          rows.push({ id: `row-${rows.length + 1}`, created_at: now, updated_at: now, ...row });
        }
        return { data: null, error: null };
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
  return { from, tables: store };
}

function setup(tables: Record<string, Row[]>) {
  const db = fakeDb({
    workspace_members: [{ user_id: USER_ID, workspace_id: WORKSPACE }],
    social_accounts: [{
      id: ACCOUNT_ID,
      workspace_id: WORKSPACE,
      external_id: "page-1",
      display_name: "Work Page",
      username: null,
      handle: "Work Page",
      platform: "facebook",
      status: "active",
      scopes: ["pages_read_engagement", "read_insights"],
      token_expires_at: null,
      encrypted_token: "enc:token"
    }],
    scheduled_posts: [],
    analytics_cache: [],
    notifications: [],
    ...tables
  });
  service.client = { from: db.from };
  const client = {
    from: db.from,
    auth: { getUser: async () => ({ data: { user: { id: USER_ID } } }) }
  };
  mocks.createClient.mockResolvedValue(client);
  return { db, client: client as unknown as SupabaseClient };
}

async function publishNow() {
  const { POST } = await import("@/app/api/meta/publish/route");
  return POST(new Request("http://localhost/api/meta/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ platform: "facebook", mediaType: "TEXT", caption: "Lesson launch", targetAccountId: "page-1" })
  }));
}

describe("rejected immediate publish", () => {
  beforeEach(() => {
    mocks.createClient.mockReset();
    mocks.publishToPlatform.mockReset();
    mocks.checkRateLimit.mockReset().mockResolvedValue({ allowed: true });
  });

  it("records the failure so the health check raises the publish-failure alert", async () => {
    const { db, client } = setup({});
    mocks.publishToPlatform.mockRejectedValue(new MetaError("META_PERMISSION_ERROR", "Meta denied this request."));

    const response = await publishNow();
    // The caller's inline error is unchanged by the extra record.
    expect(response.status).toBe(403);
    const body = await response.json() as { success: boolean; errorCode: string; message: string };
    expect(body).toMatchObject({ success: false, errorCode: "META_PERMISSION_ERROR" });
    expect(body.message).toContain("Meta denied this request.");

    const recorded = db.tables.scheduled_posts;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      workspace_id: WORKSPACE,
      user_id: USER_ID,
      account_id: ACCOUNT_ID,
      platform: "facebook",
      status: "FAILED",
      content: "Lesson launch"
    });
    expect(String(recorded[0]!.error)).toContain("Meta denied this request.");
    expect(String(recorded[0]!.idempotency_key)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const { checkWorkspaceAccountHealth } = await import("@/lib/account-health");
    const report = await checkWorkspaceAccountHealth(client, WORKSPACE);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["publishing_failed"]);
    expect(report.issues[0]!.body).toContain("Meta denied this request.");
    const alerts = db.tables.notifications.filter((row) => row.type === "account_health");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toBe("Publishing failed for Work Page");
  });

  it("records nothing for a successful immediate publish", async () => {
    const { db, client } = setup({});
    mocks.publishToPlatform.mockResolvedValue({
      success: true,
      platform: "facebook",
      postId: "ext-1",
      url: "https://facebook.com/p/1",
      publishedAt: new Date().toISOString(),
      status: "PUBLISHED"
    });

    const response = await publishNow();
    expect(response.status).toBe(200);
    expect((await response.json() as { success: boolean }).success).toBe(true);
    expect(db.tables.scheduled_posts).toHaveLength(0);

    const { checkWorkspaceAccountHealth } = await import("@/lib/account-health");
    const report = await checkWorkspaceAccountHealth(client, WORKSPACE);
    expect(report.issues).toEqual([]);
    expect(db.tables.notifications).toHaveLength(0);
  });
});
