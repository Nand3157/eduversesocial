import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  THREADS_APP_ID,
  THREADS_APP_SECRET,
  THREADS_REDIRECT_URI,
  THREADS_REQUIRED_PERMISSIONS
} from "@/lib/meta-config";
import { createClient } from "@/lib/supabase/server";
import { encrypt } from "@/lib/crypto";
import { graphRequest } from "@/lib/meta-api";
import { logger } from "@/lib/logger";
import { verifyOAuthState } from "@/lib/oauth-state";

type ThreadsTokenResponse = {
  access_token?: string;
  user_id?: string;
  expires_in?: number;
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const cookieStore = await cookies();
  const fail = (code: string) => {
    const response = NextResponse.redirect(
      new URL(`/dashboard/settings?threads=${code}`, request.url)
    );
    response.cookies.delete("threads_oauth_state");
    return response;
  };

  if (url.searchParams.get("error")) return fail("denied");

  const state = url.searchParams.get("state");
  const expectedState = cookieStore.get("threads_oauth_state")?.value;
  const supabase = await createClient();
  const { data: { user } } = supabase ? await supabase.auth.getUser() : { data: { user: null } };
  if (!supabase || !user) return fail("not_authenticated");
  if (!verifyOAuthState(expectedState, state, user.id)) return fail("state_invalid");

  const code = url.searchParams.get("code");
  if (!code || !THREADS_APP_ID || !THREADS_APP_SECRET || !THREADS_REDIRECT_URI) {
    return fail("oauth_failed");
  }

  try {
    const body = new URLSearchParams({
      client_id: THREADS_APP_ID,
      client_secret: THREADS_APP_SECRET,
      redirect_uri: THREADS_REDIRECT_URI,
      code,
      grant_type: "authorization_code"
    });
    const tokenResponse = await fetch("https://graph.threads.net/oauth/access_token", {
      method: "POST",
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(15_000)
    });
    const shortLivedToken = await tokenResponse.json() as ThreadsTokenResponse;
    if (!tokenResponse.ok || !shortLivedToken.access_token) return fail("code_invalid");

    let accessToken = shortLivedToken.access_token;
    let expiresInSeconds = shortLivedToken.expires_in ?? 60 * 60;

    // Exchange the short-lived token for a long-lived token where possible.
    // If Meta is unavailable, keep the short-lived expiry instead of claiming
    // that the token remains valid for 30 days.
    try {
      const longLivedUrl = new URL("https://graph.threads.net/access_token");
      longLivedUrl.searchParams.set("grant_type", "th_exchange_token");
      longLivedUrl.searchParams.set("client_secret", THREADS_APP_SECRET);
      longLivedUrl.searchParams.set("access_token", accessToken);
      const longLivedResponse = await fetch(longLivedUrl, {
        cache: "no-store",
        signal: AbortSignal.timeout(15_000)
      });
      const longLivedToken = await longLivedResponse.json() as ThreadsTokenResponse;
      if (longLivedResponse.ok && longLivedToken.access_token) {
        accessToken = longLivedToken.access_token;
        // Use a conservative default if Meta omits expiry metadata.
        expiresInSeconds = longLivedToken.expires_in ?? 30 * 24 * 60 * 60;
      }
    } catch {
      // Keep the short-lived token and its expiry when token exchange is down.
    }

    const profile = await graphRequest<{
      id: string;
      username?: string;
      name?: string;
    }>("threads", "me?fields=id,username,name", accessToken);

    const { data: member } = await supabase
      .from("workspace_members")
      .select("workspace_id")
      .eq("user_id", user.id)
      .limit(1)
      .maybeSingle();
    if (!member) return fail("workspace_missing");

    const { error } = await supabase.from("social_accounts").upsert({
      workspace_id: member.workspace_id,
      platform: "threads",
      handle: profile.username || profile.id,
      external_id: profile.id,
      display_name: profile.name || profile.username || profile.id,
      username: profile.username,
      encrypted_token: encrypt(accessToken),
      token_expires_at: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      status: "active",
      scopes: [...THREADS_REQUIRED_PERMISSIONS]
    }, { onConflict: "workspace_id,platform,external_id" });

    if (error) throw error;

    const response = NextResponse.redirect(
      new URL("/dashboard/settings?threads=connected", request.url)
    );
    response.cookies.delete("threads_oauth_state");
    return response;
  } catch (error) {
    logger.error("threads_oauth_callback_failed", {
      reason: error instanceof Error ? error.message : "unknown"
    });
    return fail("connection_failed");
  }
}
