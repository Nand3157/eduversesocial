"use client";

import { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertCircle, Check, Eye, Link2Off, Lock, RefreshCw, ShieldCheck, Sparkles, X } from "lucide-react";
import type { MetaAccount } from "@/lib/meta-api";

interface MetaConnectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConnected?: (accounts: MetaAccount[]) => void;
}

const STATUS_META: Record<MetaAccount["status"], { label: string; className: string }> = {
  active: { label: "Connected", className: "border-success/25 bg-success/10 text-success" },
  token_expiring: { label: "Token expiring soon", className: "border-[var(--warn)] bg-[var(--warn-soft)] text-warning-ink" },
  expired: { label: "Token expired", className: "border-danger/25 bg-danger/10 text-danger" },
  permission_required: { label: "Permission required", className: "border-[var(--warn)] bg-[var(--warn-soft)] text-warning-ink" },
  disconnected: { label: "Disconnected", className: "border-borderSoft bg-surface text-mutedText" }
};

export function MetaConnectModal({ isOpen, onClose, onConnected }: MetaConnectModalProps) {
  const router = useRouter();
  const [connecting, setConnecting] = useState<"facebook" | "instagram" | "threads" | null>(null);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [connectedList, setConnectedList] = useState<MetaAccount[]>([]);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [instagramLoginConfigured, setInstagramLoginConfigured] = useState(false);

  const loadAccounts = useCallback(async () => {
    setLoadingAccounts(true);
    setErrorMessage(null);
    setAuthRequired(false);
    try {
      const response = await fetch("/api/meta/connect", { cache: "no-store" });
      const data = await response.json();
      if (response.status === 401) {
        setAuthRequired(true);
        setErrorMessage(null);
        setConnectedList([]);
        return;
      }
      setConnectedList(data.accounts ?? []);
      setInstagramLoginConfigured(Boolean(data.instagramLoginConfigured));
      if (!response.ok && data.error) setErrorMessage(data.error);
    } catch {
      setErrorMessage("Could not reach the Meta connection service. Check your network and try again.");
    } finally {
      setLoadingAccounts(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const run = async () => {
      if (cancelled) return;
      await loadAccounts();
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [isOpen, loadAccounts]);

  const startConnect = (kind: "facebook" | "instagram" | "threads") => {
    if (authRequired) {
      router.push("/login?next=/dashboard/settings");
      return;
    }
    setConnecting(kind);
    setSuccessMessage(null);
    setErrorMessage(null);
    try {
      window.location.assign(kind === "threads" ? "/api/meta/threads" : kind === "instagram" ? "/api/meta/instagram" : "/api/meta/oauth");
    } catch {
      setErrorMessage("Could not reach the Meta connection service. Check your network and try again.");
      setConnecting(null);
    }
  };

  const disconnectAccount = async (account: MetaAccount) => {
    setLoadingAccounts(true);
    try {
      const response = await fetch("/api/meta/connect", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountId: account.id, platform: account.platform }) });
      if (!response.ok) throw new Error("Disconnect failed.");
      const next = connectedList.filter((item) => !(item.id === account.id && item.platform === account.platform));
      setConnectedList(next);
      onConnected?.(next);
      window.dispatchEvent(new Event("eduverse:analytics-refresh"));
    } catch {
      setErrorMessage("Could not disconnect the account. Retry in a moment — if it persists, reconnect and try again.");
    } finally {
      setLoadingAccounts(false);
    }
  };

  const connectedCount = connectedList.filter((account) => account.status === "active" || account.status === "token_expiring").length;
  const hasFacebookPage = connectedList.some((account) => account.platform === "facebook");
  const hasInstagramAccount = connectedList.some((account) => account.platform === "instagram");

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[88vh] w-[min(92vw,40rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-borderSoft bg-card p-6 shadow-glass">
          <div className="flex items-center justify-between border-b border-borderSoft pb-4">
            <div className="flex items-center gap-3">
              <span aria-hidden="true" className="grid h-10 w-10 place-items-center rounded-xl bg-accent-soft text-primary">
                <ShieldCheck className="h-5 w-5" />
              </span>
              <div>
                <Dialog.Title className="font-heading text-lg font-medium text-ink">{connectedList.length ? "Manage Meta accounts" : "Connect Meta accounts"}</Dialog.Title>
                <Dialog.Description className="text-xs text-mutedText">Review connected accounts or connect Instagram Business, Facebook Pages and Threads</Dialog.Description>
              </div>
            </div>
            <Dialog.Close aria-label="Close Meta connection dialog" className="rounded-lg p-2 text-mutedText transition hover:bg-surface hover:text-ink">
              <X aria-hidden="true" className="h-5 w-5" />
            </Dialog.Close>
          </div>

          <div className="mt-5 space-y-5">
            <div className="rounded-xl border border-primary/25 bg-accent-soft p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-primary">
                <Sparkles aria-hidden="true" className="h-4 w-4" />
                <span>Live Graph API connection</span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-mutedText">
                Connecting opens Meta&apos;s consent screen and returns you here. Only accounts Meta actually returns are shown — nothing is simulated.
              </p>
            </div>

            <div aria-live="polite">
              {authRequired && (
                <div className="flex items-start gap-2 rounded-xl border border-[var(--warn)] bg-[var(--warn-soft)] p-4 text-xs leading-relaxed text-warning-ink">
                  <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="space-y-2">
                    <p className="font-semibold">Sign in required</p>
                    <p className="warn-text-soft">You need to be logged in to connect Meta accounts. Sign in first, then return here to connect.</p>
                    <a href="/login?next=/dashboard/settings" className="inline-flex items-center justify-center rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-background hover:bg-ink/90">
                      Go to login
                    </a>
                  </div>
                </div>
              )}
            </div>

            <div className="grid gap-2 sm:grid-cols-3">
              <button
                onClick={() => startConnect("facebook")}
                disabled={connecting !== null || authRequired}
                className="inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl bg-ink px-4 py-2.5 text-xs font-semibold text-background transition-[background-color] hover:bg-ink/90 disabled:pointer-events-none disabled:opacity-50"
                title={authRequired ? "Sign in required" : undefined}
              >
                {connecting === "facebook" ? <RefreshCw aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Check aria-hidden="true" className="h-3.5 w-3.5" />}
                {connecting === "facebook" ? "Opening Meta…" : "Connect Facebook + linked Instagram"}
              </button>
              <button
                onClick={() => startConnect("instagram")}
                disabled={connecting !== null || authRequired || !instagramLoginConfigured}
                className="inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl border border-primary/35 bg-accent-soft px-4 py-2.5 text-xs font-semibold text-primary transition-[background-color] hover:bg-accent-soft/70 disabled:pointer-events-none disabled:opacity-50"
                title={!instagramLoginConfigured ? "Configure Instagram Login credentials on the server first" : authRequired ? "Sign in required" : undefined}
              >
                {connecting === "instagram" ? <RefreshCw aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Check aria-hidden="true" className="h-3.5 w-3.5" />}
                {connecting === "instagram" ? "Opening Instagram…" : "Connect Instagram directly"}
              </button>
              <button
                onClick={() => startConnect("threads")}
                disabled={connecting !== null || authRequired}
                className="inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl border border-borderSoft bg-surface px-4 py-2.5 text-xs font-semibold text-ink transition-[background-color] hover:bg-surfaceMuted disabled:pointer-events-none disabled:opacity-50"
                title={authRequired ? "Sign in required" : undefined}
              >
                {connecting === "threads" ? <RefreshCw aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Check aria-hidden="true" className="h-3.5 w-3.5" />}
                {connecting === "threads" ? "Opening Threads…" : "Connect Threads"}
              </button>
            </div>

            <div className="flex items-start gap-2 rounded-xl border border-success/20 bg-success/10 px-3.5 py-3">
              <Lock aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
              <p className="text-[11px] leading-relaxed text-ink">
                OAuth opens on <strong className="font-semibold text-ink">Meta&apos;s consent screen</strong>. Facebook Login discovers Pages and linked Instagram accounts; Instagram Login connects a professional Instagram account directly without a Page. Tokens are{" "}
                <strong className="font-semibold text-ink">AES-256-GCM encrypted</strong> and scoped to your workspace via RLS.
                <a href="/privacy" target="_blank" rel="noopener noreferrer" className="ml-1 font-semibold text-success hover:underline">
                  Privacy & Data Security →
                </a>
              </p>
            </div>
            <a
              href="/demo"
              className="flex items-center justify-center gap-1.5 rounded-xl border border-[var(--warn)] bg-[var(--warn-soft)] px-3 py-2.5 text-xs font-medium text-warning-ink transition hover:bg-[var(--warn-soft-strong)]"
            >
              <Eye aria-hidden="true" className="h-3.5 w-3.5" /> Prefer to preview first? Explore the demo — no account connection needed
            </a>

            <div aria-live="polite">
              {successMessage && <div className="rounded-lg border border-success/25 bg-success/10 p-3 text-xs text-success">{successMessage}</div>}
              {errorMessage && !authRequired && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/25 bg-danger/10 p-3 text-xs text-danger">
                  <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{errorMessage}</span>
                </div>
              )}
            </div>

            <div>
              <h4 className="mb-3 text-xs font-semibold text-mutedText">Accounts returned by Meta ({connectedCount} connected)</h4>
              {!loadingAccounts && hasFacebookPage && !hasInstagramAccount && (
                <p className="mb-3 rounded-xl border border-[var(--warn)] bg-[var(--warn-soft)] p-3 text-xs leading-relaxed text-warning-ink">
                  No Instagram profile was returned through Facebook Login. Use <strong>Connect Instagram directly</strong> for a Business or Creator profile, even if it is not attached to a Facebook Page.
                </p>
              )}
              {!instagramLoginConfigured && <p className="mb-3 text-[11px] leading-relaxed text-mutedText">Direct Instagram Login needs Instagram App ID, App Secret, and redirect URI configured on the server. Facebook and linked Instagram connections remain available.</p>}
              <div aria-live="polite" aria-busy={loadingAccounts}>
                {loadingAccounts ? (
                  <div className="flex items-center justify-center gap-2 rounded-xl border border-borderSoft bg-surface p-6 text-xs text-mutedText">
                    <RefreshCw aria-hidden="true" className="h-4 w-4 animate-spin" /> Checking Meta Graph API…
                  </div>
                ) : connectedList.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-borderSoft bg-surface p-6 text-center text-xs leading-relaxed text-mutedText">
                    No linked accounts yet. Connect Facebook, Instagram, or Threads above.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {connectedList.map((account) => {
                      const status = STATUS_META[account.status] ?? STATUS_META.disconnected;
                      return (
                        <div key={`${account.platform}-${account.id}`} className="flex items-center justify-between rounded-xl border border-borderSoft bg-surface p-3">
                          <div className="flex min-w-0 items-center gap-3">
                            {account.avatarUrl ? <Image src={account.avatarUrl} alt="" width={36} height={36} className="h-9 w-9 shrink-0 rounded-full border border-borderSoft object-cover" /> : <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-semibold text-primary">{account.name.slice(0, 1).toUpperCase()}</span>}
                            <div className="min-w-0">
                              <p className="truncate text-xs font-semibold text-ink">{account.name}</p>
                              {account.status === "permission_required" && <p className="mt-1 max-w-sm text-[11px] leading-relaxed text-warning-ink">Grant this tester the Page ANALYZE, MODERATE, or MANAGE task and pages_read_engagement access, then reconnect.</p>}
                              <p className="truncate text-[11px] text-mutedText">{account.platform === "instagram" ? "Instagram" : account.platform === "threads" ? "Threads" : "Facebook Page"} · {account.handle}{account.followers !== undefined ? ` · ${account.followers.toLocaleString()} followers` : ""}</p>
                            </div>
                          </div>
                          <div className="ml-3 flex shrink-0 items-center gap-2">
                            <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${status.className}`}>
                              {account.status === "active" && <Check aria-hidden="true" className="h-3 w-3" />}
                              {status.label}
                            </span>
                            {account.status === "expired" || account.status === "permission_required" ? (
                              <button onClick={() => startConnect(account.platform)} disabled={connecting !== null || account.platform === "instagram" && !instagramLoginConfigured} className="inline-flex touch-manipulation min-h-[28px] items-center gap-1 rounded-lg border border-borderSoft bg-card px-2 py-1 text-[10px] font-semibold text-primary transition-[background-color] hover:bg-surfaceMuted disabled:pointer-events-none disabled:opacity-50">
                                <RefreshCw aria-hidden="true" className="h-3 w-3" /> Reconnect
                              </button>
                            ) : (
                              <button onClick={() => disconnectAccount(account)} disabled={loadingAccounts} className="inline-flex touch-manipulation min-h-[28px] items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-medium text-danger transition hover:opacity-75 disabled:pointer-events-none disabled:opacity-50" aria-label={`Disconnect ${account.name}`}>
                                <Link2Off aria-hidden="true" className="h-3 w-3" /> Disconnect
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="mt-6 flex justify-end border-t border-borderSoft pt-4">
            <Dialog.Close className="rounded-xl border border-borderSoft bg-surface px-4 py-2 text-xs font-semibold text-ink transition hover:bg-surfaceMuted">Close</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
