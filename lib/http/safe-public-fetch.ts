import { lookup as dnsLookup } from "node:dns/promises";
import { Agent, request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { assertHttpsMedia } from "@/lib/meta-api";
import { isPublicIpAddress } from "@/lib/http/public-ip";

type Address = { address: string; family: 4 | 6 };
type FetchResult = {
  url: string;
  status: number;
  headers: Headers;
  body: Buffer;
  tooLarge: boolean;
};

function normalizedHost(hostname: string) {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

async function resolvePublicAddresses(url: URL): Promise<Address[]> {
  const hostname = normalizedHost(url.hostname);
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily as 4 | 6 }]
    : await dnsLookup(hostname, { all: true, verbatim: true });

  if (!addresses.length || addresses.some(({ address, family }) => !isPublicIpAddress(address, family))) {
    throw new Error("URL resolves to a non-public address.");
  }
  return addresses as Address[];
}

function requestPinned(
  url: URL,
  address: Address,
  headers: Record<string, string>,
  maxImageBytes: number,
  maxTextBytes: number,
  timeoutMs: number
): Promise<{ status: number; headers: Headers; body: Buffer; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const agent = new Agent({ keepAlive: false });
    let settled = false;
    const finish = (result: { status: number; headers: Headers; body: Buffer; tooLarge: boolean }) => {
      if (settled) return;
      settled = true;
      agent.destroy();
      resolve(result);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      agent.destroy();
      reject(error);
    };

    const pinnedLookup: LookupFunction = (hostname, options, callback) => {
      if (normalizedHost(hostname).toLowerCase() !== normalizedHost(url.hostname).toLowerCase()) {
        const error = Object.assign(new Error("Unexpected DNS lookup."), { code: "ENOTFOUND" });
        callback(error, "", 0);
        return;
      }
      if (typeof options === "object" && options !== null && options.all) {
        callback(null, [address]);
      } else {
        callback(null, address.address, address.family);
      }
    };

    const req = httpsRequest(url, {
      agent,
      lookup: pinnedLookup,
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    }, (response) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) responseHeaders.set(name, value.join(", "));
        else if (value !== undefined) responseHeaders.set(name, value);
      }
      const contentType = (responseHeaders.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const maxBytes = contentType.startsWith("image/") ? maxImageBytes : maxTextBytes;
      const declaredLength = Number(responseHeaders.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        response.destroy();
        finish({ status: response.statusCode ?? 502, headers: responseHeaders, body: Buffer.alloc(0), tooLarge: true });
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.byteLength;
        if (total > maxBytes) {
          response.destroy();
          finish({ status: response.statusCode ?? 502, headers: responseHeaders, body: Buffer.alloc(0), tooLarge: true });
          return;
        }
        chunks.push(buffer);
      });
      response.on("end", () => finish({
        status: response.statusCode ?? 502,
        headers: responseHeaders,
        body: Buffer.concat(chunks, total),
        tooLarge: false
      }));
      response.on("error", (error) => fail(error));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Request timed out.")));
    req.on("error", (error) => fail(error));
    req.end();
  });
}

/** Fetch a public HTTPS URL with DNS pinning, safe redirect validation, and byte/time limits. */
export async function fetchSafePublicUrl(
  input: string,
  options: { headers: Record<string, string>; maxImageBytes: number; maxTextBytes: number; timeoutMs: number }
): Promise<FetchResult> {
  let currentUrl = new URL(assertHttpsMedia(input));
  if (currentUrl.username || currentUrl.password || (currentUrl.port && currentUrl.port !== "443")) {
    throw new Error("URL credentials or non-standard ports are not allowed.");
  }

  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const addresses = await resolvePublicAddresses(currentUrl);
    const result = await requestPinned(
      currentUrl,
      addresses[0],
      options.headers,
      options.maxImageBytes,
      options.maxTextBytes,
      options.timeoutMs
    );
    const location = result.headers.get("location");
    if (result.status >= 300 && result.status < 400 && location) {
      if (redirects === 3) throw new Error("Too many redirects.");
      currentUrl = new URL(location, currentUrl);
      if (currentUrl.protocol !== "https:" || currentUrl.username || currentUrl.password || (currentUrl.port && currentUrl.port !== "443")) {
        throw new Error("Unsafe redirect target.");
      }
      continue;
    }
    return { url: currentUrl.toString(), ...result };
  }

  throw new Error("Too many redirects.");
}
