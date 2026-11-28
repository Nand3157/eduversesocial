// @vitest-environment jsdom
/**
 * Deleting a saved conversation must never run on the click that starts it:
 * both the desktop sidebar and the mobile switcher have to route through the
 * confirmation dialog. The sidebar previously called deleteConversation
 * directly, so the trash icon deleted instantly with no prompt.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChatInterface } from "@/components/dashboard/chat-interface";

const CONVERSATIONS = [
  { id: "c1", title: "Alpha rollout", updated_at: new Date().toISOString() },
  { id: "c2", title: "Beta feedback", updated_at: new Date().toISOString() }
];

const requests: Array<{ method: string; url: string }> = [];

function jsonResponse(body: unknown): Promise<Response> {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
}

const fetchMock = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  requests.push({ method: (init?.method ?? "GET").toUpperCase(), url });
  if (url.startsWith("/api/chat?conversationId=")) {
    const id = new URLSearchParams(url.split("?")[1]).get("conversationId");
    return jsonResponse({ conversationId: id, messages: [{ role: "assistant", content: `Hello from conversation ${id}` }] });
  }
  if (url.startsWith("/api/chat")) return jsonResponse({ conversations: CONVERSATIONS });
  if (url.startsWith("/api/ai/status")) return jsonResponse({ displayName: "Gemini 3.5 Flash" });
  return jsonResponse({});
};

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, fetch: fetchMock });
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false
  });
  Element.prototype.scrollIntoView = () => undefined;
});

beforeEach(() => {
  requests.length = 0;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container = null;
  document.body.innerHTML = "";
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<ChatInterface />);
  });
  await flush();
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
  await flush();
}

function deleteButtonFor(title: string): HTMLButtonElement {
  const match = [...container!.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === `Delete ${title}`
  );
  if (!match) throw new Error(`No delete button for: ${title}`);
  return match as HTMLButtonElement;
}

function dialog(): HTMLElement | null {
  return document.querySelector('[role="dialog"]');
}

function deletesRequested() {
  return requests.filter((request) => request.method === "DELETE");
}

describe("conversation delete confirmation", () => {
  it("asks before deleting from the desktop sidebar", async () => {
    await mount();
    await click(deleteButtonFor("Alpha rollout"));

    const prompt = dialog();
    expect(prompt).toBeTruthy();
    expect(prompt!.textContent).toContain("Delete “Alpha rollout”?");
    expect(prompt!.textContent).toContain("can’t be undone");
    // Nothing has been deleted yet.
    expect(deletesRequested()).toHaveLength(0);

    // The safe choice keeps the conversation.
    const keep = [...prompt!.querySelectorAll("button")].find((button) => button.textContent?.includes("Keep it"));
    await click(keep as HTMLButtonElement);
    expect(dialog()).toBeNull();
    expect(deletesRequested()).toHaveLength(0);
    expect(container!.textContent).toContain("Alpha rollout");
  });

  it("deletes only after the user confirms", async () => {
    await mount();
    await click(deleteButtonFor("Beta feedback"));
    const prompt = dialog()!;
    const confirm = [...prompt.querySelectorAll("button")].find((button) => button.textContent?.includes("Delete conversation"));
    await click(confirm as HTMLButtonElement);

    const deletes = deletesRequested();
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toBe("/api/chat?conversationId=c2");
    expect(dialog()).toBeNull();
  });

  it("asks before deleting from the mobile switcher too", async () => {
    await mount();
    const toggle = [...container!.querySelectorAll("button")].find((button) => (button.textContent ?? "").includes("Saved conversations"))!;
    await click(toggle);
    const list = container!.querySelector("#mobile-conversation-list")!;
    const trash = [...list.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Delete Alpha rollout")!;
    await click(trash);

    expect(dialog()).toBeTruthy();
    expect(deletesRequested()).toHaveLength(0);
  });
});
