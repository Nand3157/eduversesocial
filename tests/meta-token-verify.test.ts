import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decrypt: vi.fn((value: string) => `plain:${value}`)
}));

vi.mock("@/lib/crypto", () => ({ decrypt: mocks.decrypt }));

import { createMetaTokenVerifier } from "@/lib/meta-token-verify";

const CREDENTIALS = { appId: "app-1", appSecret: "secret-1" };

function response(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

describe("Meta token verification", () => {
  it("reports what Meta says about the stored token", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("/debug_token");
      return response({ data: { is_valid: true } });
    });
    const verify = createMetaTokenVerifier(fetchMock as unknown as typeof fetch, CREDENTIALS);

    await expect(verify("ciphertext")).resolves.toEqual({ valid: true });
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.pathname).toContain("/debug_token");
    expect(url.searchParams.get("input_token")).toBe("plain:ciphertext");
    expect(url.searchParams.get("access_token")).toBe("app-1|secret-1");

    const revoked = createMetaTokenVerifier(
      (async () => response({ data: { is_valid: false } })) as unknown as typeof fetch,
      CREDENTIALS
    );
    await expect(revoked("ciphertext")).resolves.toEqual({ valid: false });
  });

  it("never claims a token is revoked when Meta is unavailable or unclear", async () => {
    const serverError = createMetaTokenVerifier(
      (async () => response({ error: "boom" }, false)) as unknown as typeof fetch,
      CREDENTIALS
    );
    await expect(serverError("ciphertext")).resolves.toBeNull();

    const throwing = createMetaTokenVerifier(
      (async () => { throw new Error("network down"); }) as unknown as typeof fetch,
      CREDENTIALS
    );
    await expect(throwing("ciphertext")).resolves.toBeNull();

    const shapeless = createMetaTokenVerifier(
      (async () => response({ data: {} })) as unknown as typeof fetch,
      CREDENTIALS
    );
    await expect(shapeless("ciphertext")).resolves.toBeNull();
  });

  it("skips the call entirely without app credentials", async () => {
    const fetchMock = vi.fn();
    const verify = createMetaTokenVerifier(fetchMock as unknown as typeof fetch, {});
    await expect(verify("ciphertext")).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not treat an unreadable token as revoked", async () => {
    const fetchMock = vi.fn();
    mocks.decrypt.mockImplementationOnce(() => { throw new Error("wrong encryption key"); });
    const verify = createMetaTokenVerifier(fetchMock as unknown as typeof fetch, CREDENTIALS);
    await expect(verify("ciphertext")).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
