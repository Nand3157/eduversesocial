import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { matchesRecurringSlot } from "@/lib/recurring-slots";
import { readJsonBody } from "@/lib/http/read-json-body";

const platforms = ["instagram", "facebook", "threads"] as const;
const slotSchema = z.object({
  accountId: z.string().min(1),
  platform: z.enum(platforms),
  label: z.string().trim().min(1).max(100),
  weekday: z.number().int().min(0).max(6),
  localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().min(1).max(80),
  contentType: z.enum(["IMAGE", "VIDEO", "CAROUSEL", "TEXT"]),
  approvalRequired: z.boolean().default(true)
});

async function getContext() {
  const supabase = await createClient();
  if (!supabase) return { error: NextResponse.json({ message: "Sign in required." }, { status: 401 }) };
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: NextResponse.json({ message: "Sign in required." }, { status: 401 }) };
  const { data: member } = await supabase.from("workspace_members").select("workspace_id").eq("user_id", user.id).limit(1).maybeSingle();
  if (!member) return { error: NextResponse.json({ message: "Workspace unavailable." }, { status: 403 }) };
  // The owner is the approver for content a recurring slot holds for review.
  const { data: workspace } = await supabase.from("workspaces").select("owner_id").eq("id", member.workspace_id).maybeSingle();
  return { supabase, user, workspaceId: member.workspace_id, isOwner: workspace?.owner_id === user.id };
}

export async function GET(request: Request) {
  const context = await getContext();
  if ("error" in context) return context.error;
  const url = new URL(request.url);
  const start = url.searchParams.get("start");
  const end = url.searchParams.get("end");
  if (!start || !end || !Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end)) || Date.parse(start) >= Date.parse(end)) {
    return NextResponse.json({ message: "A valid calendar date range is required." }, { status: 400 });
  }
  // Members see their own queue; the owner sees the whole workspace so pending
  // posts from every member can be approved from one place.
  let postsQuery = context.supabase.from("scheduled_posts").select("id,platform,content,media,media_type,scheduled_at,published_at,external_post_id,status,approval_status,account_id,social_accounts!inner(display_name,username,handle)")
    .eq("workspace_id", context.workspaceId).gte("scheduled_at", start).lt("scheduled_at", end).order("scheduled_at");
  if (!context.isOwner) postsQuery = postsQuery.eq("user_id", context.user.id);

  const [posts, slots] = await Promise.all([
    postsQuery,
    context.supabase.from("recurring_content_slots").select("id,account_id,platform,label,weekday,local_time,timezone,content_type,approval_required,enabled")
      .eq("workspace_id", context.workspaceId).eq("user_id", context.user.id).eq("enabled", true)
  ]);
  if (posts.error && slots.error) return NextResponse.json({ message: "Could not load calendar posts or recurring slots." }, { status: 500 });
  const warnings = [
    ...(posts.error ? ["Scheduled posts could not load."] : []),
    ...(slots.error ? ["Recurring slots could not load."] : [])
  ];
  return NextResponse.json({ posts: posts.data ?? [], slots: slots.data ?? [], warnings });
}

export async function POST(request: Request) {
  const context = await getContext();
  if ("error" in context) return context.error;
  const body = await readJsonBody(request, 16_384);
  if (!body.ok) return NextResponse.json({ message: body.reason === "too_large" ? "Recurring slot request is too large." : "Invalid recurring slot." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = slotSchema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ message: "Invalid recurring slot." }, { status: 400 });
  try { new Intl.DateTimeFormat("en", { timeZone: parsed.data.timezone }); }
  catch { return NextResponse.json({ message: "Choose a valid timezone." }, { status: 400 }); }
  const { accountId: externalAccountId, localTime, approvalRequired, contentType, ...rest } = parsed.data;
  const { data: account } = await context.supabase.from("social_accounts").select("id")
    .eq("workspace_id", context.workspaceId).eq("external_id", externalAccountId).eq("platform", parsed.data.platform).maybeSingle();
  if (!account) return NextResponse.json({ message: "That connected account could not be found." }, { status: 404 });
  const { data, error } = await context.supabase.from("recurring_content_slots").insert({
    ...rest, account_id: account.id, user_id: context.user.id, workspace_id: context.workspaceId,
    local_time: localTime, approval_required: approvalRequired, content_type: contentType
  }).select("id").single();
  if (error) return NextResponse.json({ message: "Could not save the recurring slot." }, { status: 500 });
  return NextResponse.json({ success: true, id: data.id });
}

export async function PATCH(request: Request) {
  const context = await getContext();
  if ("error" in context) return context.error;
  const body = await readJsonBody(request, 4_096);
  if (!body.ok) return NextResponse.json({ message: body.reason === "too_large" ? "Calendar update is too large." : "Invalid calendar update." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = z.object({ id: z.string().uuid(), scheduledAt: z.string().datetime().optional(), approvalStatus: z.enum(["pending", "approved", "rejected"]).optional() })
    .refine((value) => value.scheduledAt || value.approvalStatus).safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ message: "Invalid calendar update." }, { status: 400 });
  if (parsed.data.scheduledAt && Date.parse(parsed.data.scheduledAt) <= Date.now()) return NextResponse.json({ message: "Scheduled time must be in the future." }, { status: 400 });

  // Only an approval-only change can cross the member boundary: the workspace
  // owner moderates any post, a member may only touch their own.
  const approvalOnly = Boolean(parsed.data.approvalStatus) && !parsed.data.scheduledAt;
  const canModerateOthers = context.isOwner && approvalOnly;

  const { data: current } = await context.supabase.from("scheduled_posts").select("account_id,user_id")
    .eq("id", parsed.data.id).eq("workspace_id", context.workspaceId).eq("status", "SCHEDULED").maybeSingle();
  if (!current) return NextResponse.json({ message: "Scheduled post not found or no longer editable." }, { status: 404 });
  if (current.user_id !== context.user.id && !canModerateOthers) {
    return NextResponse.json({ message: "Scheduled post not found or no longer editable." }, { status: 404 });
  }

  const update: Record<string, string> = {};
  if (parsed.data.scheduledAt) update.scheduled_at = parsed.data.scheduledAt;
  if (parsed.data.approvalStatus) update.approval_status = parsed.data.approvalStatus;
  if (parsed.data.scheduledAt && !parsed.data.approvalStatus) {
    const { data: slots } = await context.supabase.from("recurring_content_slots").select("weekday,local_time,timezone,approval_required")
      .eq("workspace_id", context.workspaceId).eq("account_id", current.account_id).eq("enabled", true).eq("approval_required", true);
    if ((slots ?? []).some((slot) => matchesRecurringSlot(parsed.data.scheduledAt!, slot))) update.approval_status = "pending";
  }

  let updateQuery = context.supabase.from("scheduled_posts").update(update)
    .eq("id", parsed.data.id).eq("workspace_id", context.workspaceId).eq("status", "SCHEDULED");
  if (!canModerateOthers) updateQuery = updateQuery.eq("user_id", context.user.id);
  const { data, error } = await updateQuery.select("id").maybeSingle();
  if (error) return NextResponse.json({ message: "Could not update the scheduled post." }, { status: 500 });
  if (!data) return NextResponse.json({ message: "Scheduled post not found or no longer editable." }, { status: 404 });
  return NextResponse.json({ success: true });
}

export async function DELETE(request: Request) {
  const context = await getContext();
  if ("error" in context) return context.error;
  const body = await readJsonBody(request, 4_096);
  if (!body.ok) return NextResponse.json({ message: body.reason === "too_large" ? "Request is too large." : "Invalid recurring slot." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = z.object({ id: z.string().uuid() }).safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ message: "Invalid recurring slot." }, { status: 400 });
  const { data, error } = await context.supabase.from("recurring_content_slots").update({ enabled: false })
    .eq("id", parsed.data.id).eq("workspace_id", context.workspaceId).eq("user_id", context.user.id).select("id").maybeSingle();
  if (error) return NextResponse.json({ message: "Could not remove the slot." }, { status: 500 });
  if (!data) return NextResponse.json({ message: "Recurring slot not found." }, { status: 404 });
  return NextResponse.json({ success: true });
}
