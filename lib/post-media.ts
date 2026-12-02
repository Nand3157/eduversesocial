import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseUrl } from "@/lib/supabase/config";
import { createServiceClient } from "@/lib/supabase/service";

/**
 * Post media lives in a private bucket, so Meta fetches it through a signed URL.
 * An upload therefore hands back a short-lived token instead of a year-long one
 * (see app/api/meta/upload), and every publish re-signs the stored reference so
 * the URL Meta receives is minutes old rather than months.
 *
 * Only URLs that point at this project's own post-media signed-object route are
 * rewritten; any other HTTPS host is returned untouched because this server
 * cannot sign it.
 */
const SIGNED_OBJECT_MARKER = "/storage/v1/object/sign/post-media/";
const SIGN_SECONDS = 60 * 60;

/** Extracts the storage object path from a post-media signed URL, or null. */
export function postMediaPathFromUrl(url: string): string | null {
  if (!supabaseUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  let base: URL;
  try {
    base = new URL(supabaseUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== base.origin) return null;

  const markerIndex = parsed.pathname.indexOf(SIGNED_OBJECT_MARKER);
  if (markerIndex === -1) return null;
  const encodedPath = parsed.pathname.slice(markerIndex + SIGNED_OBJECT_MARKER.length);
  if (!encodedPath) return null;

  try {
    return encodedPath.split("/").map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return null;
  }
}

/**
 * Re-signs any post-media references for a fresh, short window. Falls back to
 * the original URL when signing fails, so a publish attempt still proceeds with
 * whatever reference the caller already had.
 */
export async function refreshPostMediaUrls(
  fallbackClient: SupabaseClient,
  urls: string[]
): Promise<string[]> {
  if (urls.length === 0) return urls;
  const signer = createServiceClient() ?? fallbackClient;

  return Promise.all(
    urls.map(async (url) => {
      const path = postMediaPathFromUrl(url);
      if (!path) return url;
      const { data, error } = await signer.storage.from("post-media").createSignedUrl(path, SIGN_SECONDS);
      return !error && data?.signedUrl ? data.signedUrl : url;
    })
  );
}
