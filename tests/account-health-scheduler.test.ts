import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * The scheduler endpoint must run account health monitoring even when nobody
 * opens the dashboard, and a failing health sweep must never fail the publish
 * run (cron responses are all-or-nothing for the caller).
 */
const mocks = vi.hoisted(() => ({
  processDueMetaPosts: vi.fn(),
  runAccountHealthSweep: vi.fn()
}));

vi.mock("@/lib/meta-scheduler", () => ({ processDueMetaPosts: mocks.processDueMetaPosts }));
vi.mock("@/lib/account-health", () => ({ runAccountHealthSweep: mocks.runAccountHealthSweep }));
vi.mock("@/lib/supabase/service", () => ({ createServiceClient: () => ({}), hasServiceConfig: () => true }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));

async function callScheduler() {
  const { POST } = await import("@/app/api/meta/scheduler/route");
  return POST(new Request("http://localhost/api/meta/scheduler", {
    method: "POST",
    headers: { authorization: "Bearer test-scheduler-secret" }
  }));
}

describe("scheduler account health sweep", () => {
  beforeEach(() => {
    process.env.SCHEDULER_SECRET = "test-scheduler-secret";
    mocks.processDueMetaPosts.mockReset().mockResolvedValue({ processed: 2 });
    mocks.runAccountHealthSweep.mockReset();
  });

  it("runs the health sweep after publishing and reports its result", async () => {
    mocks.runAccountHealthSweep.mockResolvedValue({ workspaces: 3, issues: 5 });
    const response = await callScheduler();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ processed: 2, health: { workspaces: 3, issues: 5 } });
    expect(mocks.runAccountHealthSweep).toHaveBeenCalledTimes(1);
  });

  it("still reports the publish result when the health sweep fails", async () => {
    mocks.runAccountHealthSweep.mockRejectedValue(new Error("health database unavailable"));
    const response = await callScheduler();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ processed: 2, health: { workspaces: 0, issues: 0 } });
  });
});
