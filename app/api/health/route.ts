import { NextResponse } from "next/server";
import { checkRateLimit } from "@/lib/rate-limit";
import { headers } from "next/headers";
import { problemResponse, withRateLimitHeaders } from "@/lib/api-response";
import { getClientIp } from "@/lib/http/client-ip";

export async function GET(request: Request) {
  const incoming = await headers();
  const ip = getClientIp(incoming);
  const limit = 60;
  const rate = await checkRateLimit(`health:${ip}`, limit, 60_000);
  if (!rate.allowed) {
    return withRateLimitHeaders(
      problemResponse(429, "HEALTH_RATE_LIMITED", "Health checks are temporarily rate limited.", "Wait for Retry-After seconds, then try again.", request),
      limit,
      rate
    );
  }
  return withRateLimitHeaders(NextResponse.json({ status: "ok", timestamp: new Date().toISOString() }), limit, rate);
}
