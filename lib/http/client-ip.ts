/**
 * Vercel provides this header from its edge. Other headers such as
 * x-forwarded-for and x-real-ip may be caller-controlled when the app is
 * reachable outside the trusted proxy, so missing proxy identity shares one
 * conservative rate-limit bucket instead of accepting a spoofed address.
 */
export function getClientIp(headers: Headers) {
  const vercelIp = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  return vercelIp || "unknown";
}
