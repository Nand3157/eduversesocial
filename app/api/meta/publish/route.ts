import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { decrypt } from "@/lib/crypto";
import { publishToPlatform, safePublishResponse } from "@/lib/social-publisher";
import { checkRateLimit } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { assertHttpsMedia, type MetaPostPayload } from "@/lib/meta-api";
import { matchesRecurringSlot } from "@/lib/recurring-slots";
import { refreshInstagramLoginToken } from "@/lib/instagram-login";
import { encrypt } from "@/lib/crypto";
import { readJsonBody } from "@/lib/http/read-json-body";
import { loadAccountTokens } from "@/lib/social-tokens";
import { refreshPostMediaUrls } from "@/lib/post-media";

const schema = z.object({
  platform: z.enum(["instagram", "facebook", "threads"]),
  mediaType: z.enum(["IMAGE", "VIDEO", "CAROUSEL", "TEXT"]),
  caption: z.string().trim().min(1).max(2200),
  mediaUrls: z.array(z.string().url()).max(10).optional(),
  scheduledTime: z.string().optional(),
  idempotencyKey: z.string().uuid().optional(),
  approvalStatus: z.enum(["pending", "approved"]).optional(),
  targetAccountId: z.string().min(1),
  hashtags: z.array(z.string().regex(/^#[^\s#]{1,30}$/)).max(8).optional()
});

/**
 * Rejects payloads that Meta could never publish, as early as possible.
 * Instagram requires media; text-only Threads/Facebook posts must not carry media.
 */
export function validateMedia(input: z.infer<typeof schema>): string | null {
  const media = input.mediaUrls ?? [];
  if (input.platform === "instagram" && (input.mediaType === "TEXT" || media.length === 0)) {
    return "Instagram publishing requires accessible HTTPS media.";
  }
  if (input.mediaType !== "TEXT" && media.length === 0) {
    return `${input.mediaType.toLowerCase()} posts require at least one media URL.`;
  }
  if (input.mediaType === "TEXT" && media.length > 0) {
    return "Text posts cannot include media URLs.";
  }
  if (input.mediaType === "CAROUSEL" && media.length < 2) {
    return "Carousel posts require at least two media URLs.";
  }
  if ((input.mediaType === "IMAGE" || input.mediaType === "VIDEO") && media.length !== 1) {
    return `${input.mediaType.toLowerCase()} posts require exactly one media URL.`;
  }
  if (input.mediaType === "CAROUSEL" && input.platform !== "instagram") {
    return `Carousel publishing is not supported for ${input.platform}. Choose a single image or video.`;
  }
  if (input.platform === "facebook" && input.mediaType === "VIDEO") {
    return "Facebook video uploads are not available yet. Choose an image or text post.";
  }
  try {
    for (const url of media) assertHttpsMedia(url);
  } catch (error) {
    return error instanceof Error ? error.message : "Media URLs must be public HTTPS links.";
  }
  return null;
}

export async function POST(request: Request) {
  const body = await readJsonBody(request, 65_536);
  if (!body.ok) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: body.reason === "too_large" ? "Publish request is too large." : "Invalid publish payload." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = schema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Invalid publish payload." }, { status: 400 });
  const invalidMedia = validateMedia(parsed.data);
  if (invalidMedia) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: invalidMedia }, { status: 400 });

  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Sign in required." }, { status: 401 });
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Sign in required." }, { status: 401 });

  const rate = await checkRateLimit(`publish:${user.id}`, 10, 60_000);
  if (!rate.allowed) return NextResponse.json({ success: false, errorCode: "META_RATE_LIMIT", message: "Too many publish requests. Try again shortly." }, { status: 429 });
  if (!(await checkRateLimit(`publish:daily:${user.id}`, 100, 24 * 60 * 60 * 1000)).allowed) {
    return NextResponse.json({ success: false, errorCode: "META_RATE_LIMIT", message: "Daily publish limit reached (100/day). Try again tomorrow." }, { status: 429 });
  }

  const { data: member } = await supabase.from("workspace_members").select("workspace_id").eq("user_id", user.id).limit(1).maybeSingle();
  if (!member) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Workspace unavailable." }, { status: 403 });

  const input = parsed.data;
  if (input.scheduledTime && !input.idempotencyKey) {
    return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Please retry scheduling from the publisher." }, { status: 400 });
  }
  // Append hashtags to caption if supplied (space-separated, trimmed to 2200)
  const finalCaption = input.hashtags?.length ? `${input.caption.trim()} ${input.hashtags.join(" ")}`.slice(0, 2200) : input.caption;
  const { data: account } = await supabase
    .from("social_accounts")
    .select("id,external_id,platform,token_expires_at,status,scopes")
    .eq("workspace_id", member.workspace_id)
    .eq("platform", input.platform)
    .eq("external_id", input.targetAccountId)
    .maybeSingle();
  if (!account) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Selected account is not connected." }, { status: 409 });
  // The token ciphertext is not readable by authenticated clients, so it is
  // loaded separately for this one workspace-scoped account.
  const storedToken = (await loadAccountTokens(member.workspace_id, [account.id])).get(account.id) ?? null;
  if (!storedToken) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Selected account is not connected." }, { status: 409 });
  if (account.status === "permission_required") return NextResponse.json({ success: false, errorCode: "META_PERMISSION_ERROR", message: "Reconnect this account to restore its publishing permission." }, { status: 403 });
  if (account.token_expires_at && new Date(account.token_expires_at) <= new Date()) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Meta token expired. Reconnect account." }, { status: 401 });

  // Timezone-aware scheduling: accept ISO-8601 (UTC) values — the client sends
  // the user's local datetime converted to UTC. Past timestamps are rejected.
  if (input.scheduledTime) {
    const scheduled = new Date(input.scheduledTime);
    if (Number.isNaN(scheduled.getTime())) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Scheduled time is not a valid date." }, { status: 400 });
    if (scheduled.getTime() <= Date.now()) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: "Scheduled time must be in the future." }, { status: 400 });
    const { data: recurringSlots } = await supabase.from("recurring_content_slots")
      .select("weekday,local_time,timezone,approval_required")
      .eq("workspace_id", member.workspace_id).eq("account_id", account.id).eq("enabled", true);
    const slotRequiresApproval = (recurringSlots ?? []).some((slot) => slot.approval_required && matchesRecurringSlot(scheduled.toISOString(), slot));
    const approvalStatus = input.approvalStatus === "pending" || slotRequiresApproval ? "pending" : "approved";
    const idempotencyKey = createHash("sha256").update(JSON.stringify([
      user.id, input.idempotencyKey, input.platform, account.id, input.mediaType,
      finalCaption, input.mediaUrls ?? [], scheduled.toISOString(), approvalStatus
    ])).digest("hex");
    const { data: post, error } = await supabase
      .from("scheduled_posts")
      .insert({
        workspace_id: member.workspace_id,
        user_id: user.id,
        platform: input.platform,
        account_id: account.id,
        content: finalCaption,
        media: input.mediaUrls || [],
        media_type: input.mediaType,
        scheduled_at: scheduled.toISOString(),
        status: "SCHEDULED",
        approval_status: approvalStatus,
        idempotency_key: idempotencyKey
      })
      .select("id")
      .single();
    if (error?.code === "23505") {
      const { data: existing } = await supabase.from("scheduled_posts").select("id,status,approval_status,published_at,external_url").eq("idempotency_key", idempotencyKey).maybeSingle();
      if (existing?.status === "SCHEDULED") return NextResponse.json({ success: true, platform: input.platform, postId: existing.id, url: null, publishedAt: null, status: existing.status, approvalStatus: existing.approval_status });
      if (existing?.status === "PUBLISHING") return NextResponse.json({ success: true, platform: input.platform, postId: existing.id, url: null, publishedAt: null, status: existing.status, approvalStatus: existing.approval_status }, { status: 202 });
      if (existing?.status === "PUBLISHED") return NextResponse.json({ success: true, platform: input.platform, postId: existing.id, url: existing.external_url, publishedAt: existing.published_at, status: existing.status });
      if (existing) return NextResponse.json({ success: false, errorCode: "META_POST_STATE", message: existing.status === "PUBLISHING" ? "This post is already being published." : `This scheduled post is ${existing.status.toLowerCase()}. Create a new schedule to try again.` }, { status: 409 });
    }
    if (error) {
      logger.error("schedule_insert_failed", { platform: input.platform, reason: error.message });
      return NextResponse.json({ success: false, errorCode: "META_API_ERROR", message: "Could not schedule post." }, { status: 500 });
    }
    return NextResponse.json({ success: true, platform: input.platform, postId: post.id, url: null, publishedAt: null, status: "SCHEDULED", approvalStatus });
  }

  try {
    let token = decrypt(storedToken);
    let tokenExpiresAt = account.token_expires_at;
    if (input.platform === "instagram" && account.scopes?.includes("instagram_business_basic")) {
      const refreshed = await refreshInstagramLoginToken(token, tokenExpiresAt).catch(() => null);
      if (refreshed) {
        token = refreshed.token;
        tokenExpiresAt = refreshed.expiresAt;
        await supabase.from("social_accounts").update({ encrypted_token: encrypt(token), token_expires_at: tokenExpiresAt }).eq("id", account.id);
      }
    }
    const payload: MetaPostPayload = {
      platform: input.platform,
      mediaType: input.mediaType,
      caption: finalCaption,
      mediaUrls: input.mediaUrls || [],
      targetAccountId: account.external_id
    };
    // Re-sign stored post-media references so Meta fetches a fresh token rather
    // than the short-lived one from upload time.
    const mediaUrls = await refreshPostMediaUrls(supabase, payload.mediaUrls ?? []);
    const result = await publishToPlatform({ ...payload, mediaUrls }, token, { instagramLogin: input.platform === "instagram" && account.scopes?.includes("instagram_business_basic") });
    return NextResponse.json(result);
  } catch (error) {
    const safe = safePublishResponse(error, input.platform);
    logger.error("publish_failed", { userId: user.id, platform: input.platform, errorCode: safe.errorCode });
    if (safe.errorCode === "META_PERMISSION_ERROR") {
      safe.message = `${safe.message} Grant publish access (pages_manage_posts for Pages, instagram_content_publish for Instagram) under App Review → Permissions and Features in the Meta developer dashboard, then reconnect the account.`;
    }
    // Record the rejected attempt as a failed post, the same fact the scheduled
    // path writes, so account health monitoring raises its publish-failure alert
    // on the next check instead of the failure only living in this response.
    const { error: recordError } = await supabase.from("scheduled_posts").insert({
      workspace_id: member.workspace_id,
      user_id: user.id,
      platform: input.platform,
      account_id: account.id,
      content: finalCaption,
      media: input.mediaUrls || [],
      media_type: input.mediaType,
      scheduled_at: new Date().toISOString(),
      status: "FAILED",
      error: safe.message,
      // Immediate attempts are not idempotent; a fresh id keeps the unique
      // constraint from ever colliding with a scheduled post.
      idempotency_key: globalThis.crypto.randomUUID()
    });
    // The caller's response must not change because the record failed to save.
    if (recordError) logger.warn("publish_failure_record_failed", { platform: input.platform, reason: recordError.message });
    const status = safe.errorCode === "META_AUTH_ERROR" ? 401 : safe.errorCode === "META_PERMISSION_ERROR" ? 403 : safe.errorCode === "META_RATE_LIMIT" ? 429 : safe.errorCode === "META_INVALID_MEDIA" ? 400 : 502;
    return NextResponse.json(safe, { status });
  }
}
