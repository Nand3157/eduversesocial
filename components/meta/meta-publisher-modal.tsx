"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Send, Wand2, X, CheckCircle2, AlertCircle, Loader2, ImagePlus, Trash2, CalendarClock, CalendarDays, ChevronLeft, ChevronRight, Clock3 } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import * as Dialog from "@radix-ui/react-dialog";
import type { MetaAccount } from "@/lib/meta-api";
import { computeBestTimes } from "@/lib/best-time";
import { useAnalytics } from "@/components/dashboard/analytics-context";
import { EASE_OUT } from "@/components/motion-variants";

interface MetaPublisherModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (result: { status: string; approvalStatus?: string }) => void;
  initialCaption?: string;
  initialPlatform?: "instagram" | "facebook" | "threads";
  /** UTC ISO timestamp to prefill the schedule field (e.g. from best-time). */
  initialScheduleTime?: string;
}

type UploadedMedia = { url: string; preview: string };

type PublishResult = { message: string; isError: boolean };

const MAX_UPLOAD_MB = 4;
const MAX_UPLOADS = 4;
const FIELD_CLASS =
  "w-full rounded-xl border border-borderSoft bg-surface p-2.5 text-xs text-ink placeholder:text-faintText transition-[border-color,box-shadow] outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40";

function toDatetimeLocalValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toLocalDateTimeInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ScheduleDateTimePicker({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const parsed = value ? new Date(value) : null;
  const selectedDate = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
  const [viewMonth, setViewMonth] = useState(() => {
    const initial = selectedDate ?? new Date();
    return new Date(initial.getFullYear(), initial.getMonth(), 1);
  });

  const firstWeekday = new Date(viewMonth.getFullYear(), viewMonth.getMonth(), 1).getDay();
  const daysInMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0).getDate();
  const cells = Array.from({ length: Math.ceil((firstWeekday + daysInMonth) / 7) * 7 }, (_, index) => {
    const day = index - firstWeekday + 1;
    return day > 0 && day <= daysInMonth ? new Date(viewMonth.getFullYear(), viewMonth.getMonth(), day) : null;
  });
  const monthLabel = viewMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" });

  useEffect(() => {
    if (open) pickerRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open]);

  const chooseDay = (date: Date) => {
    const time = selectedDate ?? new Date();
    const next = new Date(date.getFullYear(), date.getMonth(), date.getDate(), time.getHours(), time.getMinutes());
    if (!selectedDate) {
      if (next.toDateString() !== new Date().toDateString()) next.setHours(9, 0, 0, 0);
      else next.setMinutes(Math.ceil(next.getMinutes() / 15) * 15, 0, 0);
    }
    onChange(toLocalDateTimeInput(next));
  };

  const updateTime = (part: "hour" | "minute", raw: string) => {
    const nextText = raw.replace(/\D/g, "").slice(0, 2);
    if (!selectedDate || !nextText) return;
    const numeric = Number(nextText);
    if (numeric > (part === "hour" ? 23 : 59)) return;
    const next = new Date(selectedDate);
    if (part === "hour") next.setHours(numeric);
    else next.setMinutes(numeric);
    onChange(toLocalDateTimeInput(next));
  };

  const today = new Date();
  const isToday = (date: Date) => date.toDateString() === today.toDateString();
  const isSelected = (date: Date) => selectedDate?.toDateString() === date.toDateString();

  return (
    <div>
      <p id="publisher-schedule-label" className="mb-2 block text-xs font-medium text-mutedText">Scheduled time (optional)</p>
      <button
        id="publisher-schedule"
        type="button"
        aria-labelledby="publisher-schedule-label publisher-schedule-value"
        aria-expanded={open}
        aria-controls="publisher-schedule-picker"
        onClick={() => {
          if (!open && selectedDate) setViewMonth(new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1));
          setOpen((current) => !current);
        }}
        className={`${FIELD_CLASS} flex min-h-10 items-center justify-between gap-3 px-3 text-left focus-visible:ring-primary/40`}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-primary"><CalendarDays aria-hidden="true" className="h-3.5 w-3.5" /></span>
          <span id="publisher-schedule-value" className={selectedDate ? "truncate text-ink" : "truncate text-faintText"}>
            {selectedDate
              ? `${selectedDate.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })} · ${String(selectedDate.getHours()).padStart(2, "0")}:${String(selectedDate.getMinutes()).padStart(2, "0")}`
              : "Choose date and time"}
          </span>
        </span>
        <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 text-faintText transition-transform ${open ? "rotate-90 text-primary" : ""}`} />
      </button>

      {open && (
        <div ref={pickerRef} id="publisher-schedule-picker" className="mt-2 rounded-xl border border-borderSoft bg-surface p-3 shadow-sm">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold text-ink">Choose a date</p>
            <div className="flex items-center gap-1">
              <button type="button" aria-label="Previous month" onClick={() => setViewMonth((month) => new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="grid h-8 w-8 place-items-center rounded-lg text-mutedText transition hover:bg-card hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"><ChevronLeft aria-hidden="true" className="h-4 w-4" /></button>
              <span aria-live="polite" className="min-w-[108px] text-center text-xs font-semibold text-ink">{monthLabel}</span>
              <button type="button" aria-label="Next month" onClick={() => setViewMonth((month) => new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="grid h-8 w-8 place-items-center rounded-lg text-mutedText transition hover:bg-card hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"><ChevronRight aria-hidden="true" className="h-4 w-4" /></button>
            </div>
          </div>

          <div aria-label={monthLabel} className="grid grid-cols-7 gap-1 text-center">
            {(["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"] as const).map((day) => <span key={day} aria-hidden="true" className="py-1 text-[10px] font-semibold text-faintText">{day}</span>)}
            {cells.map((date, index) => date ? (
              <button
                key={date.toISOString()}
                type="button"
                aria-label={date.toLocaleDateString(undefined, { dateStyle: "full" })}
                aria-pressed={isSelected(date)}
                onClick={() => chooseDay(date)}
                className={`h-8 rounded-lg text-xs tabular-nums transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${isSelected(date) ? "bg-primary font-semibold text-primary-foreground shadow-sm" : isToday(date) ? "border border-primary/35 bg-accent-soft font-semibold text-primary" : "text-ink hover:bg-card"}`}
              >{date.getDate()}</button>
            ) : <span key={`blank-${index}`} aria-hidden="true" className="h-8" />)}
          </div>

          <div className="mt-3 flex items-center justify-between border-t border-borderSoft pt-3">
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-mutedText"><Clock3 aria-hidden="true" className="h-3.5 w-3.5" /> Local time</span>
            <div className="flex items-center gap-1.5">
              <input aria-label="Hour" inputMode="numeric" maxLength={2} placeholder="HH" value={selectedDate ? String(selectedDate.getHours()).padStart(2, "0") : ""} disabled={!selectedDate} onChange={(event) => updateTime("hour", event.target.value)} className="h-9 w-12 rounded-lg border border-borderSoft bg-card text-center text-sm font-semibold tabular-nums text-ink outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:opacity-45" />
              <span aria-hidden="true" className="text-sm font-semibold text-mutedText">:</span>
              <input aria-label="Minute" inputMode="numeric" maxLength={2} placeholder="MM" value={selectedDate ? String(selectedDate.getMinutes()).padStart(2, "0") : ""} disabled={!selectedDate} onChange={(event) => updateTime("minute", event.target.value)} className="h-9 w-12 rounded-lg border border-borderSoft bg-card text-center text-sm font-semibold tabular-nums text-ink outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:opacity-45" />
              <button type="button" disabled={!selectedDate} onClick={() => setOpen(false)} className="ml-1 rounded-lg bg-primary px-3 py-2 text-[11px] font-semibold text-primary-foreground transition hover:bg-primary-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50">Done</button>
            </div>
          </div>
          <div className="mt-2 flex justify-between">
            <button type="button" onClick={() => { setViewMonth(new Date(today.getFullYear(), today.getMonth(), 1)); chooseDay(today); }} className="rounded-md px-2 py-1 text-[11px] font-medium text-primary transition hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">Today</button>
            {selectedDate && <button type="button" onClick={() => { onChange(""); setOpen(false); }} className="rounded-md px-2 py-1 text-[11px] font-medium text-mutedText transition hover:bg-card hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">Clear date</button>}
          </div>
        </div>
      )}
    </div>
  );
}

export function MetaPublisherModal({ isOpen, onClose, onSuccess, initialCaption, initialPlatform, initialScheduleTime }: MetaPublisherModalProps) {
  const [platform, setPlatform] = useState<"instagram" | "facebook" | "threads">("instagram");
  const [selectedAccount, setSelectedAccount] = useState<MetaAccount | null>(null);
  const [mediaType, setMediaType] = useState<"CAROUSEL" | "IMAGE" | "VIDEO" | "TEXT">("CAROUSEL");
  const [caption, setCaption] = useState("");
  const [mediaUrls, setMediaUrls] = useState("");
  const [uploadedMedia, setUploadedMedia] = useState<UploadedMedia[]>([]);
  const [uploading, setUploading] = useState(false);
  const [scheduleDate, setScheduleDate] = useState("");
  const [needsApproval, setNeedsApproval] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [generatingHook, setGeneratingHook] = useState(false);
  const [hookError, setHookError] = useState<string | null>(null);
  const [hookSuggestions, setHookSuggestions] = useState<string[]>([]);
  const [publishedResult, setPublishedResult] = useState<PublishResult | null>(null);
  const [connectedAccounts, setConnectedAccounts] = useState<MetaAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsLoadFailed, setAccountsLoadFailed] = useState(false);
  const [accountsRetry, setAccountsRetry] = useState(0);
  const [celebrateKey, setCelebrateKey] = useState(0);
  const [hashtags, setHashtags] = useState<string[]>([]);
  const [hashtagInput, setHashtagInput] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scheduleRequestRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const [wasOpen, setWasOpen] = useState(false);

  useEffect(() => {
    if (platform !== "instagram" && mediaType === "CAROUSEL") setMediaType("IMAGE");
    if (platform === "facebook" && mediaType === "VIDEO") setMediaType("IMAGE");
  }, [platform, mediaType]);

  if (isOpen && !wasOpen) {
    setWasOpen(true);
    setNeedsApproval(false);
    if (initialCaption) setCaption(initialCaption);
    if (initialPlatform) setPlatform(initialPlatform);
    if (initialScheduleTime) {
      const local = toDatetimeLocalValue(initialScheduleTime);
      if (local) setScheduleDate(local);
    }
  } else if (!isOpen && wasOpen) {
    setWasOpen(false);
  }

  // Best-time prefill: BestTimeCard dispatches this when the user picks a
  // window. When this modal is open we adopt the suggested slot + platform.
  useEffect(() => {
    if (!isOpen) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ iso?: string; platform?: string; label?: string }>).detail;
      if (!detail?.iso) return;
      const local = toDatetimeLocalValue(detail.iso);
      if (local) setScheduleDate(local);
      if (detail.platform === "instagram" || detail.platform === "facebook" || detail.platform === "threads") {
        setPlatform(detail.platform);
      }
      setPublishedResult({
        message: detail.label ? `Best-time slot applied: ${detail.label}. Review media + caption, then dispatch.` : "Best-time slot applied. Review media + caption, then dispatch.",
        isError: false
      });
    };
    window.addEventListener("eduverse:besttime-schedule", handler as EventListener);
    return () => window.removeEventListener("eduverse:besttime-schedule", handler as EventListener);
  }, [isOpen]);

  // Best-time suggestion for the currently selected platform, computed from
  // live timing signals in the viewer's timezone. Shown inline under the
  // schedule field so "when" is one click, not a separate research trip.
  const { data: analyticsData } = useAnalytics();
  const bestSuggestion = useMemo(() => {
    if (!isOpen) return null;
    const signals = analyticsData?.timingSignals ?? [];
    if (signals.length < 5) return null;
    let browserTz = "UTC";
    try {
      browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {}
    const result = computeBestTimes(signals, { timezone: browserTz, topN: 1, platform });
    return result.windows[0] ? { window: result.windows[0], timezone: browserTz } : null;
  }, [isOpen, analyticsData, platform]);

  useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    setAccountsLoading(true);
    setAccountsLoadFailed(false);
    fetch("/api/meta/connect", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.success === false) throw new Error("Could not load Meta channels.");
        return data;
      })
      .then((data) => {
        const accounts = Array.isArray(data?.accounts) ? data.accounts as MetaAccount[] : [];
        setConnectedAccounts(accounts);
        const firstAccount = accounts.find((account) => account.platform === initialPlatform) ?? accounts.find((account) => account.platform === "instagram" || account.platform === "facebook" || account.platform === "threads");
        setSelectedAccount(firstAccount ?? null);
        if (firstAccount) {
          setPlatform(firstAccount.platform);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setConnectedAccounts([]);
          setSelectedAccount(null);
          setAccountsLoadFailed(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAccountsLoading(false);
      });
    return () => controller.abort();
  }, [isOpen, initialPlatform, accountsRetry]);

  const typedUrls = () => mediaUrls.split(/[\n,]/).map((url) => url.trim()).filter(Boolean);
  const allMediaUrls = () => [...uploadedMedia.map((media) => media.url), ...typedUrls()];

  const handleUpload = async (file: File) => {
    if (uploading) return;
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      setHookError(`Image must be under ${MAX_UPLOAD_MB} MB.`);
      return;
    }
    if (uploadedMedia.length >= MAX_UPLOADS) {
      setHookError(`Up to ${MAX_UPLOADS} images can be uploaded.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result as string;
      setUploading(true);
      setHookError(null);
      try {
        const res = await fetch("/api/meta/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: dataUrl })
        });
        const data = await res.json();
        if (res.ok && data.url) {
          setUploadedMedia((current) => [...current, { url: data.url, preview: dataUrl }]);
        } else {
          setHookError(data.message || "Could not upload the image.");
        }
      } catch {
        setHookError("Could not reach the upload service. Check your connection and retry.");
      } finally {
        setUploading(false);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleGenerateAICaption = async () => {
    setGeneratingHook(true);
    setHookError(null);
    setHookSuggestions([]);
    try {
      const res = await fetch("/api/meta/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          mediaType,
          caption,
          mediaUrls: allMediaUrls(),
          accountName: selectedAccount?.name,
          accountHandle: selectedAccount?.handle,
          variations: 3
        }),
        signal: AbortSignal.timeout(32_000)
      });
      const data = await res.json();
      if (res.ok) {
        const suggestedHashtags = Array.isArray(data.hashtags)
          ? data.hashtags.filter((tag: unknown): tag is string => typeof tag === "string" && /^#[\p{L}\p{N}_]{1,29}$/u.test(tag))
          : [];
        if (suggestedHashtags.length) {
          setHashtags((current) => {
            const merged = new Map<string, string>();
            [...current, ...suggestedHashtags].forEach((tag) => merged.set(tag.toLocaleLowerCase(), tag));
            return [...merged.values()].slice(0, 8);
          });
        }
        if (Array.isArray(data.captions) && data.captions.length) {
          setHookSuggestions(data.captions as string[]);
          setCaption(data.captions[0] as string);
        } else if (data.caption) {
          setCaption(data.caption);
          setHookSuggestions([data.caption]);
        } else {
          setHookError("No hook returned. Try adding more detail to your caption, then generate again.");
        }
      } else {
        setHookError(data.message || "Could not generate a hook. Try again in a moment.");
      }
    } catch (error) {
      setHookError(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        ? "Hook generation took too long. Try again with fewer media items."
        : "Could not reach the hook generator. Check your network and try again.");
    } finally {
      setGeneratingHook(false);
    }
  };

  const addHashtag = () => {
    let tag = hashtagInput.trim();
    if (!tag) return;
    if (!tag.startsWith("#")) tag = `#${tag}`;
    tag = tag.replace(/\s+/g, "");
    if (tag.length < 2 || tag.length > 30) { setHookError("Hashtag must be 2–30 characters."); return; }
    if (hashtags.includes(tag)) { setHashtagInput(""); return; }
    if (hashtags.length >= 8) { setHookError("Up to 8 hashtags. Remove one to add another."); return; }
    setHashtags((h) => [...h, tag]);
    setHashtagInput("");
    setHookError(null);
  };
  const removeHashtag = (tag: string) => setHashtags((h) => h.filter((t) => t !== tag));

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connectedAccounts.length) {
      setPublishedResult({ message: "Connect a Meta account before publishing.", isError: true });
      return;
    }
    setPublishing(true);
    setPublishedResult(null);

    const parsedMediaUrls = allMediaUrls();
    const requestPayload = {
      platform,
      targetAccountId: selectedAccount?.id ?? connectedAccounts.find((account) => account.platform === platform)?.id,
      mediaType,
      caption,
      mediaUrls: mediaType === "TEXT" ? undefined : parsedMediaUrls,
      scheduledTime: scheduleDate ? new Date(scheduleDate).toISOString() : undefined,
      approvalStatus: scheduleDate && needsApproval ? "pending" : "approved",
      hashtags
    };
    const fingerprint = JSON.stringify(requestPayload);
    if (scheduleDate && scheduleRequestRef.current?.fingerprint !== fingerprint) {
      scheduleRequestRef.current = { fingerprint, key: crypto.randomUUID() };
    }

    try {
      const res = await fetch("/api/meta/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...requestPayload, ...(scheduleRequestRef.current ? { idempotencyKey: scheduleRequestRef.current.key } : {}) })
      });

      const data = await res.json();
      // Structural classification: every publish/upload response carries a
      // machine-readable `success` flag — never sniff message text for red/green.
      if (res.ok && data.success !== false) {
        if (data.status !== "PUBLISHING") scheduleRequestRef.current = null;
        setPublishedResult({ message: data.status === "SCHEDULED" ? data.approvalStatus === "pending" ? `Post scheduled for review (${data.postId})` : `Post scheduled (${data.postId})` : data.status === "PUBLISHED" ? `Published and confirmed by Meta (${data.postId})` : data.status === "PUBLISHING" ? `Post is being published (${data.postId})` : `Post status: ${data.status} (${data.postId})`, isError: false });
        setCelebrateKey((key) => key + 1);
        window.dispatchEvent(new Event("eduverse:analytics-refresh"));
        onSuccess?.({ status: data.status, approvalStatus: data.approvalStatus });
      } else {
        if (res.status === 409) scheduleRequestRef.current = null;
        setPublishedResult({ message: data.message || data.error || "Failed to publish. Check the post details and try again.", isError: true });
      }
    } catch {
      setPublishedResult({ message: "Could not reach Meta Graph API. Check your connection and try again.", isError: true });
    } finally {
      setPublishing(false);
    }
  };

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[min(92vw,42rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-borderSoft bg-card p-6 shadow-glass">
          <CelebrationBurst trigger={celebrateKey} />
          <div className="flex items-center justify-between border-b border-borderSoft pb-4">
            <div className="flex items-center gap-3">
              <span aria-hidden="true" className="grid h-10 w-10 place-items-center rounded-xl bg-accent-soft text-primary">
                <Send className="h-5 w-5" />
              </span>
              <div>
                <Dialog.Title className="font-heading text-lg font-medium text-ink">Meta Post Publisher</Dialog.Title>
                <Dialog.Description className="text-xs text-mutedText">Publish through connected Meta accounts</Dialog.Description>
              </div>
            </div>
            <Dialog.Close aria-label="Close publisher dialog" className="rounded-lg p-2 text-mutedText hover:bg-surface hover:text-ink transition">
              <X aria-hidden="true" className="h-5 w-5" />
            </Dialog.Close>
          </div>

          <form onSubmit={handlePublish} className="mt-5 space-y-5">
            {/* Target Channel */}
            <fieldset>
              <legend className="mb-2 text-xs font-medium text-mutedText">
                Target Channel {connectedAccounts.length > 1 ? `(${connectedAccounts.length} accounts returned by Meta — select one)` : ""}
              </legend>
      {accountsLoading ? (
        <div role="status" aria-live="polite" className="rounded-xl border border-dashed border-borderSoft bg-surface p-4 text-xs text-mutedText">Loading connected Meta channels…</div>
      ) : accountsLoadFailed ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-borderSoft bg-surface p-4 text-xs text-mutedText">
          <span role="alert">Meta channels could not be loaded. Check your connection and try again.</span>
          <button type="button" onClick={() => setAccountsRetry((attempt) => attempt + 1)} className="rounded-lg border border-borderSoft px-3 py-1.5 font-semibold text-ink transition hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">Try again</button>
        </div>
      ) : connectedAccounts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-borderSoft bg-surface p-4 text-xs leading-relaxed text-mutedText">No connected Meta channels were found. Connect a Facebook Page, an Instagram Business or Creator account, or Threads in Settings.</div>
      ) : <div className="grid gap-2 sm:grid-cols-2">
                {connectedAccounts.map((account) => {
                  const id = account.platform as "instagram" | "facebook" | "threads";
                  const selected = selectedAccount?.id === account.id && selectedAccount?.platform === account.platform;
                  return (
                  <button
                    key={`${id}-${account.id}`}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setPlatform(id);
                      setSelectedAccount(account);
                      if (id !== "instagram" && mediaType === "CAROUSEL") setMediaType("IMAGE");
                      if (id === "facebook" && mediaType === "VIDEO") setMediaType("IMAGE");
                    }}
                    className={`touch-manipulation rounded-xl border p-3 text-left outline-none transition-[border-color,background-color,box-shadow] focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 ${
                      selected
                        ? "border-primary bg-accent-soft text-ink"
                        : "border-borderSoft bg-surface text-mutedText hover:bg-surface"
                    }`}
                  >
                    <p className="truncate text-xs font-bold">{account.name}</p>
                    <p className="mt-0.5 text-[10px] text-mutedText">{id === "instagram" ? "Instagram Business" : id === "threads" ? "Threads" : "Facebook Page"} · {account.handle}</p>
                  </button>
                  );
                })}
              </div>}
            </fieldset>

            {/* Media Format — single column below sm: datetime-local's
                intrinsic ~180–220px width exceeds half of a 360px viewport */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-4">
              <div>
                <label htmlFor="publisher-format" className="mb-2 block text-xs font-medium text-mutedText">Format</label>
                <select
                  id="publisher-format"
                  name="format"
                  value={mediaType}
                  onChange={(e) => setMediaType(e.target.value as typeof mediaType)}
                  className={`${FIELD_CLASS} p-2.5`}
                >
                  <option value="CAROUSEL" disabled={platform !== "instagram"}>Carousel{platform !== "instagram" ? " (Instagram only)" : ""}</option>
                  <option value="IMAGE">Single Image</option>
                  <option value="VIDEO" disabled={platform === "facebook"}>Reels Short Video{platform === "facebook" ? " (not available on Facebook)" : ""}</option>
                  <option value="TEXT">Text Post</option>
                </select>
              </div>
              <div>
                <ScheduleDateTimePicker value={scheduleDate} onChange={setScheduleDate} />
                {bestSuggestion && !scheduleDate && (
                  <button
                    type="button"
                    onClick={() => {
                      const local = bestSuggestion.window.nextOccurrenceUtc ? toDatetimeLocalValue(bestSuggestion.window.nextOccurrenceUtc) : "";
                      if (local) setScheduleDate(local);
                    }}
                    className="mt-1.5 inline-flex touch-manipulation items-center gap-1.5 rounded-lg border border-primary/25 bg-accent-soft px-2 py-1 text-[11px] font-medium text-primary transition hover:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
                  >
                    <CalendarClock aria-hidden="true" className="h-3 w-3" />
                    Best for {platform}: {bestSuggestion.window.label} ({bestSuggestion.timezone})
                  </button>
                )}
                {scheduleDate && <label className="mt-2 flex items-start gap-2 text-[11px] leading-5 text-mutedText"><input type="checkbox" checked={needsApproval} onChange={(event) => setNeedsApproval(event.target.checked)} className="mt-1 accent-primary" />Require approval before the scheduled post can publish</label>}
              </div>
            </div>

            {/* Media */}
            {mediaType !== "TEXT" && (
              <div>
                <label htmlFor="publisher-media-urls" className="mb-2 block text-xs font-medium text-mutedText">
                  Media — upload images or paste public HTTPS links
                </label>

                {/* Uploaded image previews */}
                {uploadedMedia.length > 0 && (
                  <div className="mb-2 flex flex-wrap gap-2">
                    {uploadedMedia.map((media, index) => (
                      <div key={media.url} className="group relative h-16 w-16 overflow-hidden rounded-xl border border-borderSoft bg-surface">
                        {/* eslint-disable-next-line @next/next/no-img-element -- base64 data URL preview, not an optimized remote asset */}
                        <img src={media.preview} alt={`Uploaded media ${index + 1}`} width={64} height={64} loading="lazy" decoding="async" className="h-full w-full object-cover" />
                        <button
                          type="button"
                          aria-label={`Remove uploaded image ${index + 1}`}
                          onClick={() => setUploadedMedia((current) => current.filter((_, i) => i !== index))}
                          className="absolute right-0.5 top-0.5 grid h-7 w-7 place-items-center rounded-full bg-background/80 text-danger opacity-100 transition hover:bg-background md:h-5 md:w-5 md:opacity-0 md:group-hover:opacity-100"
                        >
                          <Trash2 aria-hidden="true" className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Upload control */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading || uploadedMedia.length >= MAX_UPLOADS}
                    className="inline-flex touch-manipulation items-center gap-1.5 rounded-xl border border-dashed border-borderSoft bg-surface px-3 py-2 text-xs font-semibold text-primary transition-[border-color] hover:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                  >
                    {uploading ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus aria-hidden="true" className="h-3.5 w-3.5" />}
                    {uploading ? "Uploading…" : `Upload image (${uploadedMedia.length}/${MAX_UPLOADS})`}
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                    aria-hidden="true"
                    tabIndex={-1}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleUpload(file);
                      e.target.value = "";
                    }}
                  />
                </div>

                {/* URL input */}
                <textarea
                  id="publisher-media-urls"
                  name="mediaUrls"
                  rows={2}
                  value={mediaUrls}
                  onChange={(e) => setMediaUrls(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={"Or paste links — one per line…\nhttps://example.com/media/image-1.jpg"}
                  className={`${FIELD_CLASS} mt-2 p-3`}
                />
                <p className="mt-1 text-[10px] text-faintText">Uploaded images are stored securely and become public HTTPS links. Instagram rejects media posts without at least one media item.</p>
              </div>
            )}

            {/* Caption & AI Hook */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <label htmlFor="publisher-caption" className="text-xs font-medium text-mutedText">Post Caption & Hook</label>
                <button
                  type="button"
                  onClick={handleGenerateAICaption}
                  disabled={generatingHook}
                  className="inline-flex touch-manipulation items-center gap-1 py-1 text-[11px] font-semibold text-primary transition hover:text-primary-strong focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                >
                  {generatingHook ? <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" /> : <Wand2 aria-hidden="true" className="h-3 w-3" />}
                  {generatingHook ? "Generating…" : "AI Hooks + Hashtags"}
                </button>
              </div>
              <textarea
                id="publisher-caption"
                name="caption"
                rows={4}
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
                maxLength={2200}
                className={`${FIELD_CLASS} p-3`}
                placeholder="Write your caption — AI will create 3 hook variations from it…"
              />
              <div className="mt-1 flex justify-between text-[10px] text-faintText">
                <span>Generate three hooks and relevant hashtags from your caption and media.</span>
                <span className={caption.length > 2000 ? "text-warning-ink" : ""}>{caption.length}/2200</span>
              </div>
              {hookSuggestions.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-primary">AI suggestions — click to use:</p>
                  {hookSuggestions.map((s, i) => (
                    <button key={i} type="button" onClick={() => setCaption(s)} className="w-full touch-manipulation rounded-xl border border-primary/20 bg-accent-soft px-3 py-2 text-left text-xs leading-relaxed text-ink transition-[border-color,background-color] hover:border-primary hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none">
                      <span aria-hidden="true" className="mr-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-background">{i+1}</span>{s}
                    </button>
                  ))}
                </div>
              )}
              {hookError && <p role="alert" className="mt-1 text-[11px] text-danger">{hookError}</p>}
            </div>

            {/* Hashtags - editable */}
            <div>
              <label htmlFor="publisher-hashtag" className="mb-2 block text-xs font-medium text-mutedText">Hashtags — editable ({hashtags.length}/8)</label>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {hashtags.map((tag) => (
                  <span key={tag} className="inline-flex items-center gap-1 rounded-md border border-borderSoft bg-surface px-2 py-0.5 text-[10px] font-mono text-mutedText">
                    {tag}
                    <button type="button" onClick={() => removeHashtag(tag)} aria-label={`Remove ${tag}`} className="ml-0.5 rounded-full p-0.5 hover:bg-borderSoft hover:text-ink"><X aria-hidden="true" className="h-3 w-3" /></button>
                  </span>
                ))}
                {hashtags.length === 0 && <span className="text-[10px] text-faintText italic">No hashtags — add one below</span>}
              </div>
              <div className="flex gap-2">
                <input id="publisher-hashtag" name="hashtag" value={hashtagInput} onChange={(e) => setHashtagInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); addHashtag(); }}} spellCheck={false} autoCapitalize="off" autoComplete="off" placeholder="Add #hashtag and press Enter…" className={`${FIELD_CLASS} h-8 flex-1 px-3`} maxLength={30} />
                <button type="button" onClick={addHashtag} className="touch-manipulation rounded-xl border border-borderSoft bg-surface px-3 py-1.5 text-xs font-semibold transition hover:border-primary hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none">Add</button>
                {hashtags.length > 0 && <button type="button" onClick={() => setHashtags([])} className="touch-manipulation rounded-xl px-2 py-1.5 text-xs text-mutedText transition hover:text-danger focus-visible:ring-2 focus-visible:ring-danger/40 focus-visible:outline-none">Clear</button>}
              </div>
            </div>

            <div aria-live="polite">
              {publishedResult && (
                publishedResult.isError ? (
                  <div role="alert" className="flex items-center gap-2 rounded-xl border border-danger/25 bg-danger/10 p-3 text-xs text-danger">
                    <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0" />
                    <span>{publishedResult.message}</span>
                  </div>
                ) : (
                  <div role="status" className="flex items-center gap-2 rounded-xl border border-success/25 bg-success/10 p-3 text-xs text-success">
                    <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0" />
                    <span>{publishedResult.message}</span>
                  </div>
                )
              )}
            </div>

            <div className="flex items-center justify-between border-t border-borderSoft pt-4">
              <span className="text-[11px] text-mutedText">Publish now or schedule. Media must be public HTTPS links or uploaded images.</span>
              <div className="flex gap-2">
                <Dialog.Close className="touch-manipulation rounded-xl border border-borderSoft bg-surface px-4 py-2 text-xs font-semibold text-ink transition hover:bg-surface">Cancel</Dialog.Close>
                <button
                  type="submit"
                  disabled={publishing || accountsLoading || accountsLoadFailed || connectedAccounts.length === 0}
                  className="inline-flex touch-manipulation items-center gap-2 rounded-xl bg-success px-5 py-2 text-xs font-semibold text-background transition-[background-color] hover:bg-success/90 focus-visible:ring-2 focus-visible:ring-success/50 focus-visible:ring-offset-2 focus-visible:ring-offset-card focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                >
                  <Send aria-hidden="true" className="h-3.5 w-3.5" />
                  {publishing ? "Dispatching…" : "Schedule to Meta"}
                </button>
              </div>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// Small confetti pop celebrating a successful publish. Purely decorative, so it
// is aria-hidden and pointer-events-free. MotionConfig reducedMotion="user" in
// the root layout disables it for reduced-motion users.
function CelebrationBurst({ trigger }: { trigger: number }) {
  const colors = ["var(--accent-strong)", "var(--accent)", "var(--ok)"];
  return (
    <AnimatePresence>
      {trigger > 0 && (
        <motion.div
          key={trigger}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10"
          initial={{ opacity: 1 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.4, ease: EASE_OUT }}
        >
          {Array.from({ length: 18 }, (_, i) => {
            const angle = (i / 18) * Math.PI * 2;
            const distance = 110 + (i % 3) * 40;
            const size = 5 + (i % 3) * 2;
            return (
              <motion.span
                key={i}
                className="absolute left-1/2 top-1/2 rounded-full"
                style={{ backgroundColor: colors[i % 3], height: size, width: size }}
                initial={{ opacity: 1, x: 0, y: 0, scale: 0.6 }}
                animate={{
                  opacity: [1, 1, 0],
                  scale: [0.6, 1, 0.4],
                  x: Math.cos(angle) * distance,
                  y: Math.sin(angle) * distance - 30
                }}
                transition={{ duration: 0.9, ease: EASE_OUT }}
              />
            );
          })}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
