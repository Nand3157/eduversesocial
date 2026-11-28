export type JsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "invalid" | "too_large" };

export type TextBodyResult =
  | { ok: true; value: string }
  | { ok: false; reason: "invalid" | "too_large" };

/** Read a bounded UTF-8 request body without buffering an unlimited stream. */
export async function readTextBody(request: Request, maxBytes: number): Promise<TextBodyResult> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, reason: "too_large" };
  }

  const reader = request.body?.getReader();
  if (!reader) return { ok: false, reason: "invalid" };

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "invalid" };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/**
 * Read an untrusted JSON request without buffering an unlimited body first.
 * The stream cap also protects requests that omit or lie about Content-Length.
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBodyResult> {
  try {
    const text = await readTextBody(request, maxBytes);
    if (!text.ok) return text;
    return { ok: true, value: JSON.parse(text.value) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
