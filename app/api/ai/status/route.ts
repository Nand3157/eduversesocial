import { NextResponse } from "next/server";
import { checkRateLimit } from "@/lib/rate-limit";
import { headers } from "next/headers";
import { problemResponse, withRateLimitHeaders } from "@/lib/api-response";
import { getGeminiDisplayName, getGeminiModel } from "@/lib/ai/model";
import { createClient } from "@/lib/supabase/server";
import { isGeminiAdultConfirmed, isGeminiPaidServiceConfirmed } from "@/lib/ai/eligibility";
import { getClientIp } from "@/lib/http/client-ip";

export const dynamic = "force-dynamic";

export async function GET() {
  const incoming = await headers();
  const ip = getClientIp(incoming);
  const limit = 60;
  const rate = await checkRateLimit(`ai-status:${ip}`, limit, 60_000);
  if (!rate.allowed) return withRateLimitHeaders(problemResponse(429, "AI_STATUS_RATE_LIMITED", "AI status checks are temporarily rate limited.", "Wait for Retry-After seconds, then try again."), limit, rate);
  const supabase = await createClient();
  const { data: { user } } = supabase ? await supabase.auth.getUser() : { data: { user: null } };
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const model = getGeminiModel();
  return withRateLimitHeaders(NextResponse.json(
    {
      provider: "Google Gemini",
      model,
      displayName: getGeminiDisplayName(model),
      adultConfirmed: isGeminiAdultConfirmed(user),
      paidServiceReady: isGeminiPaidServiceConfirmed()
    },
    { headers: { "Cache-Control": "no-store" } }
  ), limit, rate);
}
