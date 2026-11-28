import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient, hasServiceConfig } from "@/lib/supabase/service";
import { checkRateLimit } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { readJsonBody } from "@/lib/http/read-json-body";

export const runtime = "nodejs";

// Owner-only moderation. Set the allowed addresses via env ADMIN_EMAIL,
// REVIEW_ADMIN_EMAIL, ADMIN_EMAILS, or REVIEW_ADMIN_EMAILS in Vercel
// (comma/semicolon/space separated — never hardcode in the repo).
// Example: REVIEW_ADMIN_EMAILS="a@example.com, b@example.com"
function getAdminEmails(): string[] {
  const raw = [process.env.ADMIN_EMAIL, process.env.REVIEW_ADMIN_EMAIL, process.env.ADMIN_EMAILS, process.env.REVIEW_ADMIN_EMAILS]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(",");
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.toLowerCase().trim())
    .filter(Boolean);
}

/**
 * Admin reviews endpoint — owner-only. Requires an authenticated session
 * matching REVIEW_ADMIN_EMAIL. Uses the service-role client to read/update
 * regardless of the public `reviews` RLS (which only allows `approved` reads
 * and `pending` inserts for anon).
 *
 * This is the moderation queue that was requested after switching `POST
 * /api/reviews` to `pending`-only: pending rows are invisible on the landing
 * page until the owner approves them here. Non-owner signed-in users receive
 * 403.
 */

function serviceOr503() {
  if (!hasServiceConfig()) {
    return NextResponse.json({ error: "Review moderation is not configured. Set SUPABASE_SERVICE_ROLE_KEY." }, { status: 503 });
  }
  const client = createServiceClient();
  if (!client) return NextResponse.json({ error: "Review moderation is not configured." }, { status: 503 });
  return client;
}

async function requireAuth() {
  const supabase = await createClient();
  if (!supabase) return { error: NextResponse.json({ error: "Authentication is not configured." }, { status: 503 }), user: null as null };
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return { error: NextResponse.json({ error: "Sign in required." }, { status: 401 }), user: null as null };
  const allowed = getAdminEmails();
  if (allowed.length === 0) {
    return { error: NextResponse.json({ error: "Review moderation is not configured. Set REVIEW_ADMIN_EMAIL / ADMIN_EMAIL (comma-separated)." }, { status: 503 }), user: null as null };
  }
  if (!user.email_confirmed_at) {
    return { error: NextResponse.json({ error: "Verify the admin account email before moderating reviews." }, { status: 403 }), user: null as null };
  }
  const email = (user.email ?? "").toLowerCase().trim();
  if (!allowed.includes(email)) {
    return {
      error: NextResponse.json({ error: "Forbidden: review moderation is restricted to the owner account(s)." }, { status: 403 }),
      user: null as null
    };
  }
  return { user, error: null as null };
}

/**
 * GET — list reviews for moderation. Query params:
 *   ?status=pending|approved|rejected|all  (default pending)
 *   ?limit=1..100                           (default 50)
 */
export async function GET(request: Request) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;

  const url = new URL(request.url);
  const status = url.searchParams.get("status") ?? "pending";
  const rawLimit = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;

  if (!(await checkRateLimit(`admin-reviews:get:${auth.user!.id}`, 60, 60_000)).allowed) {
    return NextResponse.json({ error: "Too many requests. Try again shortly." }, { status: 429 });
  }

  const service = serviceOr503();
  if (service instanceof NextResponse) return service;

  const allowed: Record<string, string | null> = { pending: "pending", approved: "approved", rejected: "rejected", all: null };
  if (!Object.hasOwn(allowed, status)) return NextResponse.json({ error: "Invalid status. Use pending, approved, rejected, or all." }, { status: 400 });

  let query = service
    .from("reviews")
    .select("id,name,role,rating,content,status,created_at,user_id")
    .order("created_at", { ascending: false })
    .limit(limit);

  const filter = allowed[status];
  if (filter) query = query.eq("status", filter);

  const { data, error } = await query;
  if (error) {
    logger.error("admin_reviews_list_failed", { reason: error.message });
    return NextResponse.json({ error: "Could not load reviews." }, { status: 500 });
  }

  const [pending, approved, rejected, total] = await Promise.all([
    service.from("reviews").select("id", { count: "exact", head: true }).eq("status", "pending"),
    service.from("reviews").select("id", { count: "exact", head: true }).eq("status", "approved"),
    service.from("reviews").select("id", { count: "exact", head: true }).eq("status", "rejected"),
    service.from("reviews").select("id", { count: "exact", head: true })
  ]);
  if (pending.error || approved.error || rejected.error || total.error) {
    logger.error("admin_reviews_count_failed", { reason: pending.error?.message ?? approved.error?.message ?? rejected.error?.message ?? total.error?.message ?? "unknown" });
    return NextResponse.json({ error: "Could not load review counts." }, { status: 503 });
  }
  const counts = {
    pending: pending.count ?? 0,
    approved: approved.count ?? 0,
    rejected: rejected.count ?? 0,
    total: total.count ?? 0
  };

  return NextResponse.json({ reviews: data ?? [], counts, status: filter ?? "all" }, { headers: { "Cache-Control": "no-store" } });
}

const patchSchema = z.object({
  id: z.string().uuid(),
  action: z.enum(["approve", "reject", "pending", "delete"])
});

/**
 * PATCH — moderate a single review.
 *   { id, action: "approve" | "reject" | "pending" | "delete" }
 * `delete` hard-deletes the row (useful for spam).
 */
export async function PATCH(request: Request) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;

  const body = await readJsonBody(request, 4_096);
  if (!body.ok) return NextResponse.json({ error: body.reason === "too_large" ? "Request is too large." : "Invalid request. Provide id and action (approve | reject | pending | delete)." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = patchSchema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request. Provide id and action (approve | reject | pending | delete)." }, { status: 400 });

  if (!(await checkRateLimit(`admin-reviews:patch:${auth.user!.id}`, 30, 60_000)).allowed) {
    return NextResponse.json({ error: "Too many requests. Try again shortly." }, { status: 429 });
  }

  const service = serviceOr503();
  if (service instanceof NextResponse) return service;

  const { id, action } = parsed.data;

  if (action === "delete") {
    const { count, error } = await service.from("reviews").delete({ count: "exact" }).eq("id", id);
    if (error) {
      logger.error("admin_review_delete_failed", { reason: error.message, id });
      return NextResponse.json({ error: "Could not delete the review." }, { status: 503 });
    }
    // Deleting an unknown/stale id affects 0 rows — report that as 404 rather
    // than a success confirmation for a row that no longer existed.
    if (!count) return NextResponse.json({ error: "Review not found. It may already be deleted." }, { status: 404 });
    return NextResponse.json({ success: true, id, status: "deleted" });
  }

  const nextStatus = action === "approve" ? "approved" : action === "reject" ? "rejected" : "pending";
  const { data, error } = await service.from("reviews").update({ status: nextStatus }).eq("id", id).select("id,status").single();
  // PostgREST `.single()` reports a missing row as a client error — a stale or
  // wrong id is 404, not a server fault.
  if (error?.code === "PGRST116") {
    return NextResponse.json({ error: "Review not found. It may already be moderated or deleted." }, { status: 404 });
  }
  if (error || !data) {
    logger.error("admin_review_update_failed", { reason: error?.message, id, action });
    return NextResponse.json({ error: "Could not update the review." }, { status: 503 });
  }
  return NextResponse.json({ success: true, review: data });
}
