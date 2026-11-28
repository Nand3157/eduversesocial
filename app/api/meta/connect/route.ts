import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { checkRateLimit } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET, INSTAGRAM_REDIRECT_URI } from "@/lib/meta-config";
import { readJsonBody } from "@/lib/http/read-json-body";

const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;

export async function GET() {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Authentication is not configured.", accounts: [] }, { status: 401 });
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Sign in required.", accounts: [] }, { status: 401 });
  if (!(await checkRateLimit(`connect:get:${user.id}`, 30, 60_000)).allowed) return NextResponse.json({ success: false, errorCode: "META_RATE_LIMIT", message: "Too many requests. Try again shortly.", accounts: [] }, { status: 429 });
  const { data: member, error: memberError } = await supabase.from("workspace_members").select("workspace_id").eq("user_id", user.id).limit(1).maybeSingle();
  if (memberError) {
    logger.error("connect_workspace_lookup_failed", { reason: memberError.message });
    return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Could not load the workspace." }, { status: 500 });
  }
  if (!member) return NextResponse.json({ success: true, accounts: [], instagramLoginConfigured: Boolean(INSTAGRAM_APP_ID && INSTAGRAM_APP_SECRET && INSTAGRAM_REDIRECT_URI) });

  const { data: rows, error: accountsError } = await supabase
    .from("social_accounts")
    .select("external_id,display_name,handle,username,avatar_url,platform,status,parent_account_id,token_expires_at,created_at")
    .eq("workspace_id", member.workspace_id)
    .neq("status", "disconnected");
  if (accountsError) {
    logger.error("connect_accounts_lookup_failed", { reason: accountsError.message });
    return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Could not load connected accounts." }, { status: 500 });
  }

  const now = Date.now();
  const accounts = (rows || []).map((row) => {
    const expiresAt = row.token_expires_at ? new Date(row.token_expires_at).getTime() : null;
    let status = row.status as string;
    if (expiresAt !== null) {
      if (expiresAt <= now) status = "expired";
      else if (expiresAt - now < EXPIRING_SOON_MS) status = "token_expiring";
    }
    return {
      id: row.external_id,
      name: row.display_name || row.handle,
      platform: row.platform,
      handle: row.username ? `@${row.username}` : row.handle,
      avatarUrl: row.avatar_url || undefined,
      pageId: row.parent_account_id || undefined,
      connectedAt: row.created_at ?? new Date().toISOString(),
      status
    };
  });
  return NextResponse.json({ success: true, live: true, accounts, instagramLoginConfigured: Boolean(INSTAGRAM_APP_ID && INSTAGRAM_APP_SECRET && INSTAGRAM_REDIRECT_URI) });
}

// Disconnect targets exactly one account: either a specific external account
// or all accounts of one platform. An empty body must NOT disconnect the whole
// workspace (the previous fallback could wipe every stored token in one call).
const disconnectSchema = z
  .object({
    accountId: z.string().min(1).optional(),
    platform: z.enum(["instagram", "facebook", "threads"]).optional()
  })
  .refine((value) => Boolean(value.accountId) || Boolean(value.platform), { message: "Specify the account or platform to disconnect." })
  .refine((value) => !value.accountId || Boolean(value.platform), { message: "Specify the platform when disconnecting one account." });

export async function DELETE(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Authentication is not configured." }, { status: 401 });
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ success: false, errorCode: "META_AUTH_ERROR", message: "Sign in required." }, { status: 401 });
  if (!(await checkRateLimit(`connect:delete:${user.id}`, 20, 60_000)).allowed) return NextResponse.json({ success: false, errorCode: "META_RATE_LIMIT", message: "Too many requests. Try again shortly." }, { status: 429 });
  const { data: member } = await supabase.from("workspace_members").select("workspace_id").eq("user_id", user.id).limit(1).maybeSingle();
  if (!member) return NextResponse.json({ success: false, errorCode: "META_ACCOUNT_ERROR", message: "Workspace unavailable." }, { status: 403 });

  const body = await readJsonBody(request, 4_096);
  if (!body.ok) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: body.reason === "too_large" ? "Request is too large." : "Invalid request." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = disconnectSchema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ success: false, errorCode: "META_INVALID_MEDIA", message: parsed.error.issues[0]?.message ?? "Invalid request." }, { status: 400 });

  const filter = parsed.data.accountId
    ? { workspace_id: member.workspace_id, external_id: parsed.data.accountId, platform: parsed.data.platform }
    : { workspace_id: member.workspace_id, platform: parsed.data.platform };

  const { error } = await supabase.from("social_accounts").update({ status: "disconnected", encrypted_token: null }).match(filter);
  if (error) {
    logger.error("account_disconnect_failed", { reason: error.message });
    return NextResponse.json({ success: false, errorCode: "META_API_ERROR", message: "Could not disconnect the account." }, { status: 500 });
  }
  return NextResponse.json({ success: true });
}
