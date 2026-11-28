import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { META_APP_ID, META_APP_SECRET, META_GRAPH_VERSION, META_REDIRECT_URI } from "@/lib/meta-config";
import { createClient } from "@/lib/supabase/server";
import { encrypt } from "@/lib/crypto";
import { MetaFacebookService } from "@/lib/meta-api";
import { logger } from "@/lib/logger";
import { verifyOAuthState } from "@/lib/oauth-state";
import { SITE_URL } from "@/lib/site";
export async function GET(request: Request) {
  const url = new URL(request.url);
  const jar = await cookies();
  const state = url.searchParams.get("state");
  const expected = jar.get("meta_oauth_state")?.value;
  const fail = (code: string) => {
    const response = NextResponse.redirect(new URL(`/dashboard/settings?meta=${code}`, SITE_URL));
    response.cookies.delete("meta_oauth_state");
    return response;
  };
  if (url.searchParams.get("error")) return fail("denied");
  const supabase = await createClient();
  const { data: { user } } = supabase ? await supabase.auth.getUser() : { data: { user: null } };
  if (!supabase || !user) return fail("not_authenticated");
  if (!verifyOAuthState(expected, state, user.id)) return fail("state_invalid");
  const code = url.searchParams.get("code"); if (!code || !META_APP_ID || !META_APP_SECRET || !META_REDIRECT_URI) return fail("oauth_failed");
  try {
    const tokenUrl = new URL(`https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`); tokenUrl.searchParams.set("client_id", META_APP_ID); tokenUrl.searchParams.set("client_secret", META_APP_SECRET); tokenUrl.searchParams.set("redirect_uri", META_REDIRECT_URI); tokenUrl.searchParams.set("code", code);
    const tokenResponse = await fetch(tokenUrl, { cache: "no-store", signal: AbortSignal.timeout(15_000) }); const token = await tokenResponse.json() as { access_token?: string; expires_in?: number }; if (!tokenResponse.ok || !token.access_token) return fail("code_invalid");
    // Exchange the short-lived user token when possible. The Page token
    // returned by /me/accounts has no fixed expiry in the normal flow, though
    // Meta can invalidate it when permissions or account access change.
    let userToken = token.access_token;
    try {
      const llUrl = new URL(`https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`);
      llUrl.searchParams.set("grant_type", "fb_exchange_token");
      llUrl.searchParams.set("client_id", META_APP_ID);
      llUrl.searchParams.set("client_secret", META_APP_SECRET);
      llUrl.searchParams.set("fb_exchange_token", token.access_token);
      const llRes = await fetch(llUrl, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
      if (llRes.ok && llJson.access_token) userToken = llJson.access_token;
    } catch {
      // keep short-lived token as fallback
    }
    const { data: member } = await supabase.from("workspace_members").select("workspace_id").eq("user_id", user.id).limit(1).maybeSingle(); if (!member) return fail("workspace_missing");
    const facebook = new MetaFacebookService(userToken);
    const pages = await facebook.pages();
    if (!pages.data?.length) return fail("no_pages");
    // Persist what Meta actually granted. Merely requesting a permission does
    // not mean the account authorized it, and a successful Page connection can
    // still lack read access to its posts and insights.
    const grantedScopes = await facebook.permissions()
      .then(({ data }) => (data ?? []).filter((permission) => permission.status === "granted").map((permission) => permission.permission))
      .catch(() => [] as string[]);
    // Page tokens from this flow have no fixed expiry, so token_expires_at is
    // left null. Meta can still invalidate them when access or permissions change.
    let permissionRequired = false;
    const hasPageReadGrant = grantedScopes.includes("pages_read_engagement");
    for (const page of pages.data || []) {
      const pageTasks = new Set(page.tasks ?? []);
      const hasPageAccessTask = ["ANALYZE", "PROFILE_PLUS_ANALYZE", "MANAGE", "PROFILE_PLUS_MANAGE", "MODERATE", "PROFILE_PLUS_MODERATE", "PROFILE_PLUS_FULL_CONTROL"].some((task) => pageTasks.has(task));
      const accessStatus = !hasPageReadGrant || (page.tasks !== undefined && !hasPageAccessTask) ? "permission_required" : "active";
      permissionRequired ||= accessStatus === "permission_required";
      const { data: pageRow, error: pageSaveError } = await supabase.from("social_accounts").upsert({ workspace_id: member.workspace_id, platform: "facebook", handle: page.name, external_id: page.id, display_name: page.name, encrypted_token: encrypt(page.access_token), token_expires_at: null, scopes: grantedScopes, status: accessStatus }, { onConflict: "workspace_id,platform,external_id" }).select("id").single();
      if (pageSaveError || !pageRow) throw pageSaveError ?? new Error("Meta Page account could not be saved.");
      const linkedInstagramPage = page.instagram_business_account ? null : await facebook.instagramBusinessAccount(page.id).catch(() => null);
      const linkedInstagram = page.instagram_business_account ?? linkedInstagramPage?.instagram_business_account;
      if (linkedInstagram) {
        const instagramProfile = await facebook.instagramProfile(linkedInstagram.id, page.access_token).catch(() => ({ id: linkedInstagram.id, username: undefined, name: undefined, profile_picture_url: undefined }));
        const username = instagramProfile.username;
        const displayName = instagramProfile.name || username || page.name;
        const { error: instagramSaveError } = await supabase.from("social_accounts").upsert({ workspace_id: member.workspace_id, platform: "instagram", handle: username || linkedInstagram.id, external_id: linkedInstagram.id, display_name: displayName, username, avatar_url: instagramProfile.profile_picture_url, parent_account_id: pageRow.id, encrypted_token: encrypt(page.access_token), token_expires_at: null, scopes: grantedScopes, status: accessStatus }, { onConflict: "workspace_id,platform,external_id" });
        if (instagramSaveError) throw instagramSaveError;
      }
    }
    const response = NextResponse.redirect(new URL(`/dashboard/settings?meta=${permissionRequired ? "permission_required" : "connected"}`, SITE_URL)); response.cookies.delete("meta_oauth_state"); return response;
  } catch (error) {
    logger.error("meta_oauth_callback_failed", { reason: error instanceof Error ? error.message : "unknown" });
    return fail("connection_failed");
  }
}
