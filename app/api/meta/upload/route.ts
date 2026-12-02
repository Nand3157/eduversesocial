import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { checkRateLimit } from "@/lib/rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";

export const runtime = "nodejs";

const uploadSchema = z.object({
  // Base64 data URL, capped like chat attachments so a malicious client
  // cannot burn unbounded storage or bandwidth.
  image: z.string().startsWith("data:").max(4_000_000)
});

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif"
};

// The data-URL MIME header is client-declared, so verify the actual bytes
// before storing: a mismatch would let HTML or scripts land in the public
// bucket disguised as an image.
function sniffImageMime(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  const gifHeader = buffer.subarray(0, 6).toString("latin1");
  if (gifHeader === "GIF89a" || gifHeader === "GIF87a") return "image/gif";
  return null;
}

// Per-user media quota, counted in the same units it limits: the number of
// image objects the user has stored (including orphans that were never
// attached to a post — those leave no DB row, so only the object store knows
// about them). The previous check counted `scheduled_posts` rows instead, so
// text-only workspaces could be locked out of uploads at 1000 posts while
// orphaned media grew without bound.
const UPLOAD_FILE_QUOTA = 500;

export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ success: false, message: "Sign in required." }, { status: 401 });
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ success: false, message: "Sign in required." }, { status: 401 });

  const rate = await checkRateLimit(`upload:${user.id}`, 15, 60_000);
  if (!rate.allowed) return NextResponse.json({ success: false, message: "Too many uploads. Try again shortly." }, { status: 429 });
  if (!(await checkRateLimit(`upload:daily:${user.id}`, 100, 24 * 60 * 60 * 1000)).allowed) {
    return NextResponse.json({ success: false, message: "Daily upload limit reached (100/day). Try again tomorrow." }, { status: 429 });
  }

  const body = await readJsonBody(request, 4_100_000);
  if (!body.ok) return NextResponse.json({ success: false, message: body.reason === "too_large" ? "Image must be under 4 MB." : "Invalid image payload." }, { status: body.reason === "too_large" ? 413 : 400 });
  const parsed = uploadSchema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ success: false, message: "Invalid image payload." }, { status: 400 });
  // Storage quota: count this user's stored media objects. A listing failure
  // must not lock the user out, so it fails open (the daily rate limit above
  // remains the anti-loop guard either way).
  const { data: objects, error: listError } = await supabase.storage
    .from("post-media")
    .list(`uploads/${user.id}`, { limit: 1000 });
  if (!listError && objects && objects.length >= UPLOAD_FILE_QUOTA) {
    return NextResponse.json({ success: false, message: `Upload storage limit reached (${UPLOAD_FILE_QUOTA} files). Delete old media before uploading more.` }, { status: 429 });
  }

  const match = parsed.data.image.match(/^data:([^;]+);base64,(.*)$/);
  if (!match) return NextResponse.json({ success: false, message: "Invalid image data." }, { status: 400 });
  const mime = match[1].toLowerCase();
  const ext = MIME_EXT[mime];
  if (!ext) return NextResponse.json({ success: false, message: "Only PNG, JPEG, WebP and GIF images are supported." }, { status: 400 });

  const buffer = Buffer.from(match[2], "base64");
  // RFC 9110: a body that is too large for the endpoint to process is 413
  // (Payload Too Large), not a generic 400 — the request itself is well-formed.
  if (!buffer.length) return NextResponse.json({ success: false, message: "Image must be under 4 MB." }, { status: 400 });
  if (buffer.length > 4 * 1024 * 1024) {
    return NextResponse.json({ success: false, errorCode: "IMAGE_TOO_LARGE", message: "Image must be under 4 MB." }, { status: 413 });
  }
  const sniffedMime = sniffImageMime(buffer);
  if (!sniffedMime || sniffedMime !== mime) {
    return NextResponse.json({ success: false, message: "File content does not match a supported image type." }, { status: 400 });
  }

  const path = `uploads/${user.id}/${randomUUID()}.${ext}`;
  const { error } = await supabase.storage
    .from("post-media")
    .upload(path, buffer, { contentType: mime, upsert: false });
  if (error) return NextResponse.json({ success: false, message: "Could not store the image." }, { status: 500 });

  // Bucket is private (public=false), so the client gets a short-lived signed
  // URL only. Publishing re-signs the stored reference (lib/post-media.ts), so
  // Meta never receives a token that outlives the request by more than an hour.
  const { data: signed, error: signedError } = await supabase.storage.from("post-media").createSignedUrl(path, 60 * 60);
  if (signedError || !signed?.signedUrl) {
    await supabase.storage.from("post-media").remove([path]);
    return NextResponse.json({ success: false, message: "Could not create a secure media link." }, { status: 500 });
  }
  return NextResponse.json({ success: true, url: signed.signedUrl });
}
