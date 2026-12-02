/**
 * Headers a deployment may nominate as the authoritative client address. Only
 * these names are accepted, so a misconfigured value can never point the limiter
 * at an arbitrary, attacker-supplied header.
 *
 * Vercel is the default because it sets `x-vercel-forwarded-for` at its edge and
 * strips client-supplied copies. Other hosts must opt in explicitly with
 * TRUSTED_IP_HEADER, and must only do so behind a proxy that overwrites the
 * header — otherwise every client shares the fallback bucket below.
 */
const TRUSTED_IP_HEADERS = [
  "x-vercel-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "x-forwarded-for"
] as const;

export type TrustedIpHeader = (typeof TRUSTED_IP_HEADERS)[number];

const DEFAULT_HEADER: TrustedIpHeader = "x-vercel-forwarded-for";

/** The configured trusted header, or the Vercel default when unset/invalid. */
export function trustedIpHeader(): TrustedIpHeader {
  const configured = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase();
  return (TRUSTED_IP_HEADERS as readonly string[]).includes(configured ?? "")
    ? (configured as TrustedIpHeader)
    : DEFAULT_HEADER;
}

/**
 * Returns the caller's address from the trusted proxy header. Other headers such
 * as x-forwarded-for and x-real-ip may be caller-controlled when the app is
 * reachable outside the trusted proxy, so they are only read when the deployment
 * nominates them. Missing identity shares one conservative bucket instead of
 * accepting a spoofed address.
 */
export function getClientIp(headers: Headers) {
  const vercelIp = headers.get(trustedIpHeader())?.split(",")[0]?.trim();
  return vercelIp || "unknown";
}
