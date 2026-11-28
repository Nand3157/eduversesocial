import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { processDueMetaPosts } from "@/lib/meta-scheduler";
import { runAccountHealthSweep } from "@/lib/account-health";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient, hasServiceConfig } from "@/lib/supabase/service";
import { checkRateLimit } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { readJsonBody } from "@/lib/http/read-json-body";
import { getClientIp } from "@/lib/http/client-ip";

/**
 * Scheduler worker endpoint. Guarded by SCHEDULER_SECRET and executed with a
 * service-role client because cron requests carry no user session and row-level
 * security would otherwise block every read and write. Vercel Cron injects
 * `Authorization: Bearer $CRON_SECRET` automatically, so CRON_SECRET is
 * accepted as an alias for SCHEDULER_SECRET. The endpoint fails closed: when
 * neither secret is configured it refuses to run instead of serving
 * service-role work to unauthenticated callers.
 */
export async function POST(request: Request) {
  const secret = process.env.SCHEDULER_SECRET ?? process.env.CRON_SECRET;
  if (!secret) {
    logger.error("scheduler_secret_missing");
    return NextResponse.json({ error: "Scheduler is not configured." }, { status: 503 });
  }
  // Timing-safe compare so the guard cannot be probed byte-by-byte via timing.
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const ip = getClientIp(request.headers);
  if (!(await checkRateLimit(`scheduler:${ip}`, 10, 60_000)).allowed) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const supabase = createServiceClient();
  if (!supabase || !hasServiceConfig()) return NextResponse.json({ error: "Scheduler database access is not configured. Set SUPABASE_SERVICE_ROLE_KEY." }, { status: 503 });
  const result = await processDueMetaPosts(supabase);
  // The daily cron is the only guaranteed wake-up, so account health alerts
  // (expired tokens, revoked permissions, failed publishes, stalled syncs) are
  // refreshed here as well as on each notifications visit. A health failure
  // must never fail the publish run.
  const health = await runAccountHealthSweep(supabase).catch((cause) => {
    logger.warn("account_health_sweep_failed", { reason: cause instanceof Error ? cause.message : "unknown" });
    return { workspaces: 0, issues: 0 };
  });
  return NextResponse.json({ ...result, health });
}

const patchSchema = z.object({
  id: z.string().uuid(),
  action: z.enum(["cancel", "reschedule"]),
  scheduledAt: z.string().datetime().optional()
}).refine((value) => value.action === "cancel" || Boolean(value.scheduledAt));

/**
 * Authenticated user management of their own scheduled posts:
 * cancel an SCHEDULED/DRAFT post, or move it to a new future time.
 */
export async function PATCH(request: Request) {
  const body = await readJsonBody(request, 4_096);
  if (!body.ok) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: body.reason === "too_large" ? "Request is too large." : "Invalid request." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = patchSchema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Invalid request." }, { status: 400 });

  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Authentication is not configured." }, { status: 401 });
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Sign in required." }, { status: 401 });
  if (!(await checkRateLimit(`scheduler-patch:${user.id}`, 20, 60_000)).allowed) {
    return NextResponse.json({ success: false, errorCode: "META_RATE_LIMIT", message: "Too many requests. Try again shortly." }, { status: 429 });
  }

  const { data: post } = await supabase
    .from("scheduled_posts")
    .select("id,status")
    .eq("id", parsed.data.id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!post) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Scheduled post not found." }, { status: 404 });
  if (post.status !== "SCHEDULED" && post.status !== "DRAFT") {
    return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: `A ${post.status.toLowerCase()} post cannot be changed.` }, { status: 409 });
  }

  if (parsed.data.action === "cancel") {
    const { data, error } = await supabase.from("scheduled_posts").update({ status: "CANCELLED", updated_at: new Date().toISOString() })
      .eq("id", parsed.data.id).eq("user_id", user.id).in("status", ["SCHEDULED", "DRAFT"]).select("id").maybeSingle();
    if (error) return NextResponse.json({ success: false, errorCode: "META_API_ERROR", message: "Could not cancel the post." }, { status: 500 });
    if (!data) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "The post changed before it could be cancelled. Refresh and try again." }, { status: 409 });
    return NextResponse.json({ success: true, id: parsed.data.id, status: "CANCELLED" });
  }

  if (!parsed.data.scheduledAt) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "A new scheduled time is required." }, { status: 400 });
  const scheduled = new Date(parsed.data.scheduledAt);
  if (Number.isNaN(scheduled.getTime())) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Scheduled time is not a valid date." }, { status: 400 });
  if (scheduled.getTime() <= Date.now()) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Scheduled time must be in the future." }, { status: 400 });
  const { data, error } = await supabase.from("scheduled_posts").update({ status: "SCHEDULED", scheduled_at: scheduled.toISOString(), updated_at: new Date().toISOString() })
    .eq("id", parsed.data.id).eq("user_id", user.id).in("status", ["SCHEDULED", "DRAFT"]).select("id").maybeSingle();
  if (error) return NextResponse.json({ success: false, errorCode: "META_API_ERROR", message: "Could not reschedule the post." }, { status: 500 });
  if (!data) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "The post changed before it could be rescheduled. Refresh and try again." }, { status: 409 });
  return NextResponse.json({ success: true, id: parsed.data.id, status: "SCHEDULED", scheduledAt: scheduled.toISOString() });
}
