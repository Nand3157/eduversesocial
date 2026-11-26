"use client";

import React, { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { Bot, ChevronDown, CloudOff, ImageIcon, Mic, Send, Sparkles, Cpu, Globe, Loader2, Square, Trash2, Volume2, VolumeX, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SPRING_SOFT } from "@/components/motion-variants";
import { useAnalytics } from "@/components/dashboard/analytics-context";
import { AnalyticsAccountSelector } from "@/components/dashboard/analytics-account-selector";
import { useVoiceRecorder } from "@/components/dashboard/use-voice-recorder";
import { useTts } from "@/components/dashboard/use-tts";
import { VOICE_LANGUAGES } from "@/lib/ai/voice-input";
import { decodeClipToPcm } from "@/lib/audio/pcm-clip";
import { useDashboardStore } from "@/lib/stores/dashboard-store";
import { accountStorageKey } from "@/lib/account-storage";
import { DEFAULT_TTS_PRESENTATION, isTtsPresentation, TTS_PREFERENCE_STORAGE_KEY, type TtsPresentation } from "@/lib/ai/tts-preference";
import { confirmGeminiAdultAccess } from "@/actions/auth";

type Message = {
  role: "assistant" | "user";
  content: string;
  image?: string;
  provider?: string;
  id?: string;
  created_at?: string;
};

type Conversation = { id: string; title: string; updated_at: string };
type CachedChatPage = { id: string; messages: Message[]; hasMore: boolean };
type ChatSessionCache = { activeId?: string; conversations: Conversation[]; pages: CachedChatPage[] };

const CHAT_CACHE_LIMIT = 5;

function readChatSessionCache(key: string): ChatSessionCache {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    if (!value || typeof value !== "object") return { conversations: [], pages: [] };
    return {
      activeId: typeof value.activeId === "string" ? value.activeId : undefined,
      conversations: Array.isArray(value.conversations) ? value.conversations.slice(0, CHAT_CACHE_LIMIT) : [],
      pages: Array.isArray(value.pages) ? value.pages.slice(0, CHAT_CACHE_LIMIT) : []
    };
  } catch {
    return { conversations: [], pages: [] };
  }
}

function writeChatSessionCache(key: string, cache: ChatSessionCache) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(cache));
  } catch {
    // The cache is optional; chat history remains available from the server.
  }
}

function cacheConversationList(key: string, conversations: Conversation[]) {
  const cache = readChatSessionCache(key);
  writeChatSessionCache(key, { ...cache, conversations: conversations.slice(0, CHAT_CACHE_LIMIT) });
}

function cacheChatPage(key: string, id: string, messages: Message[], hasMore: boolean) {
  const cache = readChatSessionCache(key);
  const page = {
    id,
    messages: messages.slice(-20).map((message) => ({ role: message.role, content: message.content, id: message.id, created_at: message.created_at, provider: message.provider })),
    hasMore
  };
  writeChatSessionCache(key, {
    ...cache,
    activeId: id,
    pages: [page, ...cache.pages.filter((item) => item.id !== id)].slice(0, CHAT_CACHE_LIMIT)
  });
}

function removeCachedChat(key: string, id: string) {
  const cache = readChatSessionCache(key);
  writeChatSessionCache(key, {
    ...cache,
    activeId: cache.activeId === id ? undefined : cache.activeId,
    conversations: cache.conversations.filter((item) => item.id !== id),
    pages: cache.pages.filter((item) => item.id !== id)
  });
}

// Identity of the latest assistant message for voice-mode bookkeeping: index
// plus cheap content fingerprint, so a re-render of the same reply never
// re-triggers speech while a genuinely new reply always does.
function voiceSignature(index: number, content: string) {
  return `${index}:${content.length}:${content.slice(-40)}`;
}

function timeAgo(iso: string) {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

const welcome: Message = {
  role: "assistant",
  content: "I can help with content and audience questions. When live Meta data is connected, I use your workspace signals to ground recommendations. What would you like to explore?"
};

function formatInline(text: string): React.ReactNode {
  const parts = text.split(/(\*\*.*?\*\*|`.*?`|\*.*?\*)/g);
  return parts.map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={index} className="font-semibold text-ink">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={index}
          className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-xs font-semibold text-primary"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <em key={index} className="italic">
          {part.slice(1, -1)}
        </em>
      );
    }
    return part;
  });
}

const FormattedMarkdown = React.memo(function FormattedMarkdown({ content }: { content: string }) {
  if (!content) return <span className="animate-pulse opacity-60">Thinking…</span>;

  const lines = content.split("\n");
  const elements: React.ReactNode[] = [];

  lines.forEach((line, i) => {
    const trimmed = line.trim();

    if (!trimmed) {
      elements.push(<div key={`sp-${i}`} className="h-1.5" />);
      return;
    }

    if (trimmed.startsWith("#### ")) {
      elements.push(
        <p key={i} className="mb-1 mt-3 text-xs font-bold text-primary">
          {formatInline(trimmed.slice(5))}
        </p>
      );
      return;
    }

    if (trimmed.startsWith("### ")) {
      elements.push(
        <p key={i} className="mb-1.5 mt-3.5 text-xs font-bold uppercase tracking-wider text-primary">
          {formatInline(trimmed.slice(4))}
        </p>
      );
      return;
    }

    if (trimmed.startsWith("## ")) {
      elements.push(
        <p key={i} className="mb-1 mt-4 text-sm font-bold text-ink">
          {formatInline(trimmed.slice(3))}
        </p>
      );
      return;
    }

    if (trimmed.startsWith("> ")) {
      elements.push(
        <blockquote
          key={i}
          className="my-2 rounded-r-lg border-l border-primary/60 bg-accent-soft p-2.5 text-xs leading-relaxed text-ink"
        >
          {formatInline(trimmed.slice(2))}
        </blockquote>
      );
      return;
    }

    if (trimmed === "---") {
      elements.push(<hr key={i} className="my-3 border-borderSoft" />);
      return;
    }

    const numMatch = trimmed.match(/^(\d+)\.\s+(.*)/);
    if (numMatch) {
      elements.push(
        <div key={i} className="my-1.5 flex items-start gap-2 text-sm leading-relaxed">
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-accent-soft text-[11px] font-bold text-primary">
            {numMatch[1]}
          </span>
          <div className="flex-1 text-ink">{formatInline(numMatch[2])}</div>
        </div>
      );
      return;
    }

    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      elements.push(
        <div key={i} className="my-1 flex items-start gap-2 pl-1 text-sm leading-relaxed text-ink">
          <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary/70" />
          <div className="flex-1">{formatInline(trimmed.slice(2))}</div>
        </div>
      );
      return;
    }

    elements.push(
      <p key={i} className="my-1 text-sm leading-relaxed text-ink">
        {formatInline(trimmed)}
      </p>
    );
  });

  return <div className="space-y-0.5">{elements}</div>;
});

/**
 * Live input meter. It is deliberately the ONLY thing that reacts to the
 * recorder's per-frame amplitude: the level arrives via a listener bus and is
 * written straight to the DOM (style transforms), so no React state updates —
 * and no re-reconciliation of the message tree — happen while recording.
 */
const LevelMeter = React.memo(function LevelMeter({
  onLevel
}: {
  onLevel: (listener: (level: number) => void) => () => void;
}) {
  const haloRef = useRef<HTMLSpanElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return onLevel((level) => {
      if (haloRef.current) haloRef.current.style.transform = `scale(${1 + level})`;
      if (trackRef.current) trackRef.current.style.width = `${Math.round(level * 100)}%`;
    });
  }, [onLevel]);

  return (
    <>
      <span className="relative grid h-8 w-8 shrink-0 place-items-center">
        <span ref={haloRef} className="absolute inset-0 rounded-full bg-danger/20" aria-hidden="true" />
        <span className="relative h-2.5 w-2.5 rounded-full bg-danger" />
      </span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-borderSoft">
        <div ref={trackRef} className="h-full rounded-full bg-primary transition-[width] duration-100" />
      </div>
    </>
  );
});

// Shared by the desktop aside and the mobile switcher so both stay in sync.
function ConversationItems({
  activeId,
  conversations,
  loading,
  busy,
  deletingId,
  error,
  onSelect,
  onDelete
}: {
  activeId?: string;
  conversations: Conversation[];
  loading: boolean;
  busy: boolean;
  deletingId: string | null;
  error: string | null;
  onSelect: (id: string) => void;
  onDelete: (conversation: Conversation) => void;
}) {
  if (loading) return <p className="mt-2 text-xs leading-5 text-mutedText">Loading…</p>;
  if (conversations.length === 0) {
    return <>
      {error && <p role="alert" className="mt-2 text-xs leading-5 text-danger">{error}</p>}
      <p className="mt-2 text-xs leading-5 text-mutedText">Your latest conversation is restored automatically.</p>
    </>;
  }
  return (
    <>
      {error && <p role="alert" className="mt-2 text-xs leading-5 text-danger">{error}</p>}
      <ul className="mt-2 space-y-1">
        {conversations.map((conversation) => {
          const active = conversation.id === activeId;
          return (
            <li key={conversation.id} className="flex items-stretch gap-1">
              <button
                type="button"
                onClick={() => onSelect(conversation.id)}
                aria-current={active ? "true" : undefined}
                disabled={deletingId !== null || loading}
                className={`min-w-0 flex-1 touch-manipulation rounded-lg px-2.5 py-2 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 ${
                  active ? "bg-ink text-background" : "text-mutedText hover:bg-card hover:text-ink"
                }`}
              >
                <span className="block truncate font-medium">{conversation.title || "New conversation"}</span>
                <span className={`mt-0.5 block text-[10px] ${active ? "text-background/60" : "text-faintText"}`}>{timeAgo(conversation.updated_at)}</span>
              </button>
              <button
                type="button"
                aria-label={`Delete ${conversation.title || "conversation"}`}
                title="Delete conversation"
                disabled={deletingId !== null || loading || busy}
                onClick={() => onDelete(conversation)}
                className="grid w-9 shrink-0 place-items-center rounded-lg text-mutedText transition hover:bg-danger/10 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/40 disabled:pointer-events-none disabled:opacity-50"
              >
                {deletingId === conversation.id ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function ChatInterface() {
  const reduceMotion = useReducedMotion();
  const { data: analytics, selectedAccountId } = useAnalytics();
  const prompts = analytics?.live
    ? [
        "Which recent post performed best?",
        "What patterns do you see in my recent posts?",
        "What should I test next with my audience?",
        "When are my strongest posting windows?"
      ]
    : [
        "How can I improve engagement on my posts?",
        "Draft a caption for my next post",
        "What metrics should I review each week?",
        "Help me plan a week of posts"
      ];
  const userEmail = useDashboardStore((state) => state.userEmail);
  const voiceModeStorageKey = accountStorageKey("eduverse:voice-mode", userEmail);
  const ttsPreferenceStorageKey = accountStorageKey(TTS_PREFERENCE_STORAGE_KEY, userEmail);
  const chatCacheKey = accountStorageKey("eduverse:chat-history", userEmail);
  const [ttsPresentation, setTtsPresentation] = useState<TtsPresentation>(DEFAULT_TTS_PRESENTATION);
  const [messages, setMessages] = useState<Message[]>([welcome]);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string>();
  const [input, setInput] = useState("");
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [thinking, setThinking] = useState(false);
  // Neutral until /api/ai/status confirms the provider — avoids displaying an
  // unverified product claim if the status check fails.
  const [activeProvider, setActiveProvider] = useState<string>("AI assistant");
  const [geminiStatus, setGeminiStatus] = useState<{ adultConfirmed: boolean; paidServiceReady: boolean } | null>(null);
  const [geminiStatusFailed, setGeminiStatusFailed] = useState(false);
  const [confirmingAdult, setConfirmingAdult] = useState(false);
  const [adultConfirmError, setAdultConfirmError] = useState<string | null>(null);
  const geminiAvailable = Boolean(geminiStatus?.adultConfirmed && geminiStatus.paidServiceReady);
  const [imageError, setImageError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [deletingConversationId, setDeletingConversationId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);

  useEffect(() => {
    queueMicrotask(() => {
      try {
        const saved = localStorage.getItem(ttsPreferenceStorageKey);
        setTtsPresentation(isTtsPresentation(saved) ? saved : DEFAULT_TTS_PRESENTATION);
      } catch {
        setTtsPresentation(DEFAULT_TTS_PRESENTATION);
      }
    });
  }, [ttsPreferenceStorageKey]);
  const [conversationError, setConversationError] = useState<string | null>(null);
  // Mobile-only disclosure for the conversation list (the desktop aside is lg+).
  const [conversationsOpen, setConversationsOpen] = useState(false);
  // Server reports "saving is down" via X-Chat-Persistence: unavailable —
  // surfaced as a non-blocking notice instead of being silently dropped.
  const [persistenceWarning, setPersistenceWarning] = useState(false);
  const [showSources, setShowSources] = useState<Record<number, boolean>>({});

  // Voice input (Gemini 3.5 Transcribe). The chosen code is only a hint — the
  // model detects the language on its own and follows code-switching.
  const [languageCode, setLanguageCode] = useState("auto");
  const [transcribing, setTranscribing] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const transcribeClip = async (clip: Blob) => {
    setTranscribing(true);
    setVoiceError(null);
    try {
      // Decoded here, not on the server: Node has no Web Audio API, so a
      // webm/opus or mp4/aac recording could never be turned into the PCM the
      // transcription endpoint requires.
      const pcm = await decodeClipToPcm(clip);
      const response = await fetch("/api/ai/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audio: pcm.base64, sampleRate: pcm.sampleRate, languageCode })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.error ?? "Could not transcribe the recording. Try again.");
      }
      const text = (payload?.text as string | undefined)?.trim();
      if (!text) {
        throw new Error("No speech was detected in the recording.");
      }
      setInput((current) => (current ? `${current} ${text}` : text));
      textareaRef.current?.focus();
    } catch (error) {
      setVoiceError(error instanceof Error ? error.message : "Could not transcribe the recording.");
    } finally {
      setTranscribing(false);
    }
  };

  const recorder = useVoiceRecorder(transcribeClip);

  // Read-aloud playback for assistant replies (Gemini 3.8 Flash-Lite TTS via
  // /api/ai/tts). One clip at a time; switching conversations stops playback.
  const tts = useTts();
  const { toggle: ttsToggle } = tts;

  // Voice mode: every new assistant reply is read aloud as it finishes —
  // dictate with the mic, send, and just listen. Persists across visits.
  const [voiceMode, setVoiceMode] = useState(() => {
    try { return window.localStorage.getItem(voiceModeStorageKey) === "1"; } catch { return false; }
  });
  useEffect(() => {
    queueMicrotask(() => {
      try { setVoiceMode(window.localStorage.getItem(voiceModeStorageKey) === "1"); }
      catch { setVoiceMode(false); }
    });
  }, [voiceModeStorageKey]);
  // Signature of the last assistant message voice mode has handled (or the
  // baseline captured when the mode was enabled, so existing history is
  // never read aloud retroactively).
  const voiceSpokenRef = useRef("");

  const toggleVoiceMode = () => {
    const next = !voiceMode;
    setVoiceMode(next);
    try {
      window.localStorage.setItem(voiceModeStorageKey, next ? "1" : "0");
    } catch {
      // Storage can be unavailable (private mode); the toggle still works
      // for this session.
    }
    if (next) {
      const last = messages.at(-1);
      voiceSpokenRef.current = last?.role === "assistant" ? voiceSignature(messages.length - 1, last.content) : "";
    } else {
      tts.stop();
    }
  };

  // Auto-read fires only on a thinking → done transition, so restored
  // history and stream render ticks never trigger speech.
  const prevThinkingRef = useRef(false);
  useEffect(() => {
    const wasThinking = prevThinkingRef.current;
    prevThinkingRef.current = thinking;
    // Fire only when a reply generated in this session just finished; on
    // mount (wasThinking=false) restored history must stay silent.
    if (!geminiAvailable || !voiceMode || !wasThinking || thinking) return;
    const last = messages.at(-1);
    if (!last || last.role !== "assistant" || !last.content) return;
    const signature = voiceSignature(messages.length - 1, last.content);
    if (voiceSpokenRef.current === signature) return;
    voiceSpokenRef.current = signature;
    ttsToggle(messages.length - 1, last.content, ttsPresentation);
  }, [geminiAvailable, voiceMode, thinking, messages, ttsToggle, ttsPresentation]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  // Bumped whenever the visible conversation changes (switch or new). A send
  // captures the value when it starts and may only write while it still matches,
  // so a superseded stream can never clobber the newly opened messages — while
  // replies and errors for the *current* view always render.
  const viewGenerationRef = useRef(0);
  // Streaming state: the answer accumulates in a ref and renders on a timer so
  // a burst of network chunks does not re-parse the whole markdown answer on
  // every chunk (O(n^2) work for long replies).
  const answerRef = useRef("");
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preserveHistoryScrollRef = useRef(false);

  const refreshConversations = () => {
    fetch("/api/chat?list=1", { cache: "no-store" })
      .then(async (r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.conversations) {
          setConversations(data.conversations as Conversation[]);
          cacheConversationList(chatCacheKey, data.conversations as Conversation[]);
        }
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    const generation = viewGenerationRef.current;
    const cached = readChatSessionCache(chatCacheKey);
    let canceled = false;
    queueMicrotask(() => {
      if (canceled) return;
      if (cached.conversations.length) setConversations(cached.conversations);
      const cachedPage = cached.pages.find((page) => page.id === cached.activeId);
      if (cachedPage) {
        setConversationId(cachedPage.id);
        setMessages(cachedPage.messages);
        setHasOlderMessages(cachedPage.hasMore);
      }
    });
    fetch("/api/chat")
      .then(async (r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (viewGenerationRef.current !== generation) return;
        if (data?.conversations) {
          setConversations(data.conversations as Conversation[]);
          cacheConversationList(chatCacheKey, data.conversations as Conversation[]);
        }
        if (data?.conversationId && data.messages?.length) {
          setConversationId(data.conversationId);
          setMessages(data.messages as Message[]);
          setHasOlderMessages(Boolean(data.hasMore));
          cacheChatPage(chatCacheKey, data.conversationId, data.messages as Message[], Boolean(data.hasMore));
        }
      })
      .catch(() => undefined);
    return () => { canceled = true; };
  }, [chatCacheKey]);

  const openConversation = async (id: string) => {
    if (loadingConversation || id === conversationId) return;
    setLoadingConversation(true);
    const generation = ++viewGenerationRef.current;
    const cached = readChatSessionCache(chatCacheKey).pages.find((page) => page.id === id);
    if (cached) {
      setConversationId(id);
      setMessages(cached.messages);
      setHasOlderMessages(cached.hasMore);
    }
    try {
      const response = await fetch(`/api/chat?conversationId=${encodeURIComponent(id)}`, { cache: "no-store" });
      const data = await response.json();
      if (viewGenerationRef.current === generation && response.ok && data?.messages) {
        tts.stop();
        setConversationId(id);
        setMessages(data.messages as Message[]);
        setHasOlderMessages(Boolean(data.hasMore));
        setHistoryError(null);
        cacheChatPage(chatCacheKey, id, data.messages as Message[], Boolean(data.hasMore));
        setInput("");
        setImagePreview(null);
        setPersistenceWarning(false);
      }
    } catch {
      // Keep the current conversation on failure.
    } finally {
      setLoadingConversation(false);
    }
  };

  const requestDeleteConversation = (conversation: Conversation) => {
    setConversationError(null);
    setPendingDelete(conversation);
  };

  const deleteConversation = async (conversation: Conversation) => {
    setDeletingConversationId(conversation.id);
    setConversationError(null);
    try {
      const response = await fetch(`/api/chat?conversationId=${encodeURIComponent(conversation.id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error ?? "Could not delete this conversation. Try again.");
      const remaining = conversations.filter((item) => item.id !== conversation.id);
      setConversations(remaining);
      removeCachedChat(chatCacheKey, conversation.id);
      if (conversation.id === conversationId) {
        if (remaining[0]) {
          setConversationId(undefined);
          setMessages([welcome]);
          setHasOlderMessages(false);
          setHistoryError(null);
          setInput("");
          setImagePreview(null);
          setPersistenceWarning(false);
          tts.stop();
          await openConversation(remaining[0].id);
        } else startNewConversation();
      }
    } catch (error) {
      setConversationError(error instanceof Error ? error.message : "Could not delete this conversation. Try again.");
    } finally {
      setDeletingConversationId(null);
    }
  };

  const startNewConversation = () => {
    viewGenerationRef.current += 1;
    tts.stop();
    setConversationId(undefined);
    setMessages([welcome]);
    setHasOlderMessages(false);
    setHistoryError(null);
    const cache = readChatSessionCache(chatCacheKey);
    writeChatSessionCache(chatCacheKey, { ...cache, activeId: undefined });
    setInput("");
    setImagePreview(null);
    setConversationsOpen(false);
    setPersistenceWarning(false);
  };

  useEffect(() => {
    fetch("/api/ai/status", { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error("AI status unavailable");
        return response.json();
      })
      .then((data) => {
        if (data?.displayName) setActiveProvider(data.displayName);
        if (data) setGeminiStatus({ adultConfirmed: Boolean(data.adultConfirmed), paidServiceReady: Boolean(data.paidServiceReady) });
        else throw new Error("AI status unavailable");
      })
      .catch(() => setGeminiStatusFailed(true));
  }, []);

  async function confirmAdultUse() {
    if (confirmingAdult) return;
    setConfirmingAdult(true);
    setAdultConfirmError(null);
    try {
      const result = await confirmGeminiAdultAccess();
      if (result.error) {
        setAdultConfirmError(result.error);
        return;
      }
      setGeminiStatus((current) => current ? { ...current, adultConfirmed: true } : current);
    } catch {
      setAdultConfirmError("Could not save your confirmation. Please try again.");
    } finally {
      setConfirmingAdult(false);
    }
  }

  const prevMessageCountRef = useRef(messages.length);
  // Autoscroll only when the reader is already near the bottom — scrolling to
  // the newest message must never yank someone reading earlier history.
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const loadOlderMessages = async () => {
    const firstMessage = messages.find((message) => message.created_at);
    if (!conversationId || !firstMessage?.created_at || loadingOlderMessages || loadingConversation || !hasOlderMessages) return;
    const generation = viewGenerationRef.current;
    const container = scrollContainerRef.current;
    const previousHeight = container?.scrollHeight ?? 0;
    const previousTop = container?.scrollTop ?? 0;
    setLoadingOlderMessages(true);
    setHistoryError(null);
    try {
      const query = new URLSearchParams({ conversationId, before: firstMessage.created_at });
      const response = await fetch(`/api/chat?${query}`, { cache: "no-store" });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error ?? "Could not load earlier messages.");
      if (viewGenerationRef.current !== generation) return;
      const olderMessages = Array.isArray(data?.messages) ? data.messages as Message[] : [];
      preserveHistoryScrollRef.current = true;
      setMessages((current) => [...olderMessages, ...current]);
      setHasOlderMessages(Boolean(data?.hasMore));
      cacheChatPage(chatCacheKey, conversationId, [...olderMessages, ...messages], Boolean(data?.hasMore));
      requestAnimationFrame(() => {
        if (container) container.scrollTop = container.scrollHeight - previousHeight + previousTop;
      });
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "Could not load earlier messages.");
    } finally {
      setLoadingOlderMessages(false);
    }
  };
  useEffect(() => {
    if (preserveHistoryScrollRef.current) {
      preserveHistoryScrollRef.current = false;
      prevMessageCountRef.current = messages.length;
      return;
    }
    const isNewMessage = messages.length !== prevMessageCountRef.current;
    prevMessageCountRef.current = messages.length;
    const container = scrollContainerRef.current;
    const nearBottom =
      !container ||
      container.scrollHeight - container.scrollTop - container.clientHeight < 160;
    if (!nearBottom && !isNewMessage) return;
    bottomRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : isNewMessage ? "smooth" : "auto" });
  }, [messages, reduceMotion]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  // Clear any pending stream render when the component unmounts mid-stream so
  // setMessages never fires after navigation away.
  useEffect(() => {
    return () => {
      if (streamTimerRef.current) {
        clearTimeout(streamTimerRef.current);
        streamTimerRef.current = null;
      }
    };
  }, []);

  function handleImageChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImageError(null);
    if (file.size > 4 * 1024 * 1024) {
      setImageError("Image must be under 4 MB — choose a smaller file.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setImagePreview(reader.result as string);
    reader.readAsDataURL(file);
    e.target.value = "";
  }

  function removeImage() {
    setImagePreview(null);
    setImageError(null);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Ignore Enter during IME composition (candidate selection) so Japanese,
    // Korean and Chinese input does not send the message prematurely.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!thinking && (input.trim() || imagePreview)) {
        handleSubmit();
      }
    }
  }

  async function handleSubmit(e?: FormEvent) {
    e?.preventDefault();
    if (!geminiAvailable) return;
    const question = input.trim();
    if ((!question && !imagePreview) || thinking) return;

    const userMessage: Message = {
      role: "user",
      content: question || "(image attached)",
      ...(imagePreview ? { image: imagePreview } : {})
    };

    const nextMessages = [...messages, userMessage];
    const requestMessages = nextMessages.slice(-12);
    // The API sends at most the latest image in its model context.
    // Drop older image data here so base64 attachments are not retransmitted
    // with every follow-up message.
    let latestImageIndex = -1;
    requestMessages.forEach((message, index) => {
      if (message.image) latestImageIndex = index;
    });
    const modelMessages = requestMessages.map((message, index) => ({
      role: message.role,
      // Keep the current question intact while clipping oversized history;
      // the full transcript stays in the UI and database.
      content: index === requestMessages.length - 1 ? message.content : message.content.slice(0, 2400),
      ...(index === latestImageIndex && message.image ? { image: message.image } : {})
    }));
    setMessages([...nextMessages, { role: "assistant", content: "" }]);
    setInput("");
    setImagePreview(null);
    setThinking(true);
    // Any conversation switch from here on invalidates this stream's writes.
    const generation = viewGenerationRef.current;
    const requestTimeout = AbortSignal.timeout(90_000);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId,
          selectedAccountId: selectedAccountId || undefined,
          messages: modelMessages
        }),
        signal: requestTimeout
      });

      if (!response.ok || !response.body) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error ?? "Unable to generate a response. Check your connection and try again.");
      }

      const providerHeader = response.headers.get("X-AI-Provider");
      const modelHeader = response.headers.get("X-AI-Model");
      if (providerHeader === "gemini" || modelHeader) setActiveProvider(modelHeader ?? "Gemini");

      const activeConversationId = response.headers.get("X-Conversation-ID") ?? conversationId;
      setConversationId(activeConversationId);
      // Persistence failures are visible: the server kept answering the AI
      // stream but could not save the turn (workspace/DB unavailable).
      setPersistenceWarning(response.headers.get("X-Chat-Persistence") === "unavailable");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      answerRef.current = "";
      const renderStream = () => {
        // If the user opened a different conversation while streaming, drop the
        // render into the old one (the server still persists the answer to the
        // original conversation).
        if (viewGenerationRef.current !== generation) return;
        setMessages([
          ...nextMessages,
          { role: "assistant", content: answerRef.current, provider: providerHeader ?? "ai" }
        ]);
      };
      const scheduleRender = () => {
        if (streamTimerRef.current) return;
        streamTimerRef.current = setTimeout(() => {
          streamTimerRef.current = null;
          renderStream();
        }, 100);
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        answerRef.current += decoder.decode(value, { stream: true });
        scheduleRender();
      }
      if (streamTimerRef.current) {
        clearTimeout(streamTimerRef.current);
        streamTimerRef.current = null;
      }
      renderStream();

      if (!answerRef.current) throw new Error("The AI engine returned an empty reply. Rephrase your question and try again.");
      if (activeConversationId) {
        cacheChatPage(chatCacheKey, activeConversationId, [...nextMessages, { role: "assistant", content: answerRef.current, provider: providerHeader ?? "ai" }], hasOlderMessages);
      }
    } catch (error) {
      const message = requestTimeout.aborted
        ? "This request took too long. Please try again."
        : error instanceof Error ? error.message : "Unable to generate a response.";
      if (viewGenerationRef.current === generation) {
        setMessages([
          ...nextMessages,
          { role: "assistant", content: `I couldn't complete that request. ${message}` }
        ]);
      }
    } finally {
      setThinking(false);
      refreshConversations();
      textareaRef.current?.focus();
    }
  }

  return (
    <div className="grid h-[calc(100dvh_-_160px_-_env(safe-area-inset-bottom))] min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-2xl border border-borderSoft bg-card shadow-sm sm:h-[calc(100dvh_-_168px_-_env(safe-area-inset-bottom))] lg:h-[calc(100dvh-150px)] lg:grid-cols-[240px_1fr] lg:grid-rows-[minmax(0,1fr)]">
      {/* Compact conversation switcher for phones/tablets — the aside below is lg+ only */}
      <div className="max-h-[38dvh] overflow-y-auto border-b border-borderSoft bg-surface p-2.5 sm:max-h-[55dvh] sm:p-3 lg:hidden">
        <div className="flex items-center gap-2">
          <Button aria-label="New conversation" className="shrink-0 bg-ink text-background hover:bg-ink/90" onClick={startNewConversation} size="sm">
            <Sparkles aria-hidden="true" className="h-4 w-4" />
            <span className="sm:hidden">New</span>
            <span className="hidden sm:inline">New conversation</span>
          </Button>
          <Button
            aria-controls="mobile-conversation-list"
            aria-expanded={conversationsOpen}
            className="flex-1 justify-between"
            onClick={() => setConversationsOpen((open) => !open)}
            size="sm"
            variant="secondary"
          >
            <span className="truncate sm:hidden">Saved ({conversations.length})</span>
            <span className="hidden sm:inline">Saved conversations ({conversations.length})</span>
            <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 transition-transform ${conversationsOpen ? "rotate-180" : ""}`} />
          </Button>
        </div>
        {conversationsOpen && (
          <div className="mt-3 max-h-[55vh] overflow-y-auto rounded-xl border border-borderSoft bg-card p-2" id="mobile-conversation-list">
            <ConversationItems
              activeId={conversationId}
              conversations={conversations}
              loading={loadingConversation}
              busy={thinking}
              deletingId={deletingConversationId}
              error={conversationError}
              onSelect={(id) => {
                setConversationsOpen(false);
                void openConversation(id);
              }}
              onDelete={requestDeleteConversation}
            />
          </div>
        )}
      </div>

      {/* Sidebar - ice to match Atlas, with separation */}
      <aside className="hidden min-h-0 flex-col overflow-hidden border-r border-borderSoft bg-surface p-4 lg:flex">
        <Button
          className="w-full shrink-0 bg-ink text-background hover:bg-ink/90"
          onClick={startNewConversation}
          size="sm"
        >
          <Sparkles aria-hidden="true" className="h-4 w-4" />
          New conversation
        </Button>
        <p className="mt-7 shrink-0 text-xs font-semibold uppercase tracking-wider text-mutedText">
          Saved conversations
        </p>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
          <ConversationItems
            activeId={conversationId}
            conversations={conversations}
            loading={loadingConversation}
            busy={thinking}
            deletingId={deletingConversationId}
            error={conversationError}
            onSelect={(id) => void openConversation(id)}
            onDelete={requestDeleteConversation}
          />
        </div>

        <div className="mt-4 shrink-0 rounded-xl border border-borderSoft bg-card p-3">
          <div className="flex items-center gap-2 text-xs font-medium text-primary">
            <Cpu aria-hidden="true" className="h-3.5 w-3.5" />
            Active AI engine
          </div>
          <p className="mt-1 text-xs text-mutedText">{activeProvider}</p>
        </div>

        <div className="mt-4 shrink-0 rounded-xl border border-borderSoft bg-card p-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-mutedText">Tips</p>
          <ul className="mt-2 space-y-1.5 text-xs text-mutedText">
            <li>
              <strong className="text-ink">Enter</strong> — send message
            </li>
            <li>
              <strong className="text-ink">Shift+Enter</strong> — new line
            </li>
            <li>Attach an image for visual analysis</li>
            <li>
              <strong className="text-ink">Mic</strong> — dictate in any language; speech is transcribed with Gemini 3.5 Transcribe and lands in the message box for review before sending
            </li>
            <li>
              <strong className="text-ink">Listen</strong> — hear any reply read aloud with Gemini 3.8 Flash-Lite TTS
            </li>
            <li>
              <strong className="text-ink">Voice mode</strong> — new replies are read aloud automatically; combine with the mic for a hands-free loop
            </li>
          </ul>
        </div>
      </aside>

      {/* Chat panel */}
      <section className="flex min-h-0 flex-col overflow-hidden">
        {/* Header */}
        <div className="shrink-0 border-b border-borderSoft px-3 py-3 sm:p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <span aria-hidden="true" className="grid h-9 w-9 place-items-center rounded-full bg-primary text-background">
                <Bot className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <h1 className="truncate font-heading text-base font-medium text-ink sm:text-lg">EduVerse Assistant</h1>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <p className="truncate text-xs text-success">{activeProvider} · memory-aware</p>
                  <span className="hidden lg:inline-flex"><AnalyticsAccountSelector /></span>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleVoiceMode}
                aria-pressed={voiceMode}
                aria-label={voiceMode ? "Turn voice mode off" : "Turn voice mode on — replies are read aloud automatically"}
                title={voiceMode ? "Voice mode is on — replies play automatically" : "Voice mode off"}
                className={`grid h-9 w-9 shrink-0 touch-manipulation place-items-center rounded-full border transition focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none ${
                  voiceMode
                    ? "border-transparent bg-primary text-background hover:bg-primary/90"
                    : "border-borderSoft text-mutedText hover:border-primary hover:text-primary"
                }`}
              >
                {voiceMode ? <Volume2 aria-hidden="true" className="h-4 w-4" /> : <VolumeX aria-hidden="true" className="h-4 w-4" />}
              </button>
              <Badge variant="primary" className="hidden sm:inline-flex">
                {activeProvider}
              </Badge>
            </div>
          </div>
        </div>

        {/* Messages */}
        <div ref={scrollContainerRef} role="log" aria-live="polite" aria-label="Conversation messages" className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3 sm:space-y-5 sm:p-5">
          {hasOlderMessages && (
            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={() => void loadOlderMessages()}
                disabled={loadingOlderMessages || loadingConversation}
                className="min-h-[36px] touch-manipulation rounded-full border border-borderSoft px-3 py-1.5 text-xs font-medium text-mutedText transition hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50"
              >
                {loadingOlderMessages ? <><Loader2 aria-hidden="true" className="mr-1.5 inline h-3 w-3 animate-spin" />Loading earlier messages…</> : "Load earlier messages"}
              </button>
              {historyError && <p role="alert" className="text-xs text-danger">{historyError}</p>}
            </div>
          )}
          <AnimatePresence initial={false}>
            {messages.map((message, index) => (
              <motion.div
                key={`${message.role}-${index}`}
                initial={{ opacity: 0, y: 12, scale: 0.99 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                className={message.role === "user" ? "ml-auto max-w-xl space-y-2" : "max-w-xl"}
              >
                {message.role === "user" && message.image && (
                  <div className="flex justify-end">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      loading="lazy"
                      decoding="async"
                      src={message.image}
                      alt="Attached image"
                      className="max-h-48 max-w-xs rounded-xl border border-borderSoft object-cover shadow"
                    />
                  </div>
                )}

                <div
                  className={
                    message.role === "user"
                      ? "ml-auto max-w-xl break-words rounded-2xl rounded-tr-sm bg-ink p-4 text-sm leading-6 text-background"
                      : "max-w-xl break-words rounded-2xl rounded-tl-sm border border-borderSoft bg-surface p-4 text-sm leading-6 text-ink"
                  }
                >
                  {message.role === "user" ? (
                    <span className="whitespace-pre-wrap">{message.content}</span>
                  ) : (
                    <>
                      <FormattedMarkdown content={message.content} />
                      {message.content && (
                        <div className="mt-3 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => tts.toggle(index, message.content, ttsPresentation)}
                            disabled={tts.unsupported || (tts.loadingIndex !== null && tts.loadingIndex !== index) || Boolean(tts.playingIndex !== null && tts.playingIndex !== index)}
                            aria-label={tts.playingIndex === index ? "Stop reading aloud" : "Read this reply aloud"}
                            title={tts.playingIndex === index ? (tts.usingDeviceVoice ? "Stop (device voice)" : "Stop") : "Read aloud"}
                            className="inline-flex min-h-[32px] touch-manipulation items-center gap-1.5 rounded-full border border-borderSoft px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-mutedText transition hover:border-primary hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {tts.loadingIndex === index ? (
                              <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
                            ) : (
                              <Volume2 aria-hidden="true" className="h-3 w-3" />
                            )}
                            {tts.playingIndex === index ? "Stop" : "Listen"}
                          </button>
                          {tts.playingIndex === index && tts.usingDeviceVoice && (
                            <span className="text-[10px] text-mutedText">device voice</span>
                          )}
                          {tts.errorIndex === index && <span className="text-[10px] text-danger">Could not play this reply.</span>}
                        </div>
                      )}
                      {/* Citations / provenance — grounded in live analytics, never invented */}
                      {message.content && (
                        <div className="mt-3 border-t border-borderSoft pt-2">
                          <button onClick={() => setShowSources((s) => ({ ...s, [index]: !s[index] }))} aria-expanded={Boolean(showSources[index])} className="inline-flex min-h-[32px] touch-manipulation items-center gap-1 py-1 text-[10px] font-semibold uppercase tracking-wider text-primary transition hover:text-primary-strong focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none">
                            <Cpu aria-hidden="true" className="h-3 w-3" /> {showSources[index] ? "Hide sources" : "Show sources"} · {analytics?.live ? `${analytics.accounts.length} accounts · ${analytics.recentPosts.length} posts` : "no live data — connect Meta"}
                          </button>
                          {showSources[index] && (
                            <div className="mt-2 space-y-1.5 rounded-xl bg-card border border-borderSoft p-2.5">
                              <p className="text-[10px] font-semibold uppercase tracking-wider text-faintText">Grounded in</p>
                              {analytics?.live ? (
                                <>
                                  {(analytics?.memoryItems ?? []).slice(0, 2).map((m, i) => <p key={i} className="text-xs leading-5 text-mutedText">• {m}</p>)}
                                  {(analytics?.metrics ?? []).slice(0, 2).map((m) => <p key={m.label} className="text-xs text-mutedText">• {m.label}: {m.value}{m.suffix} — {m.detail}</p>)}
                                  {analytics?.recentPosts?.[0] && <p className="text-xs text-mutedText">• Top post: “{(analytics.recentPosts[0].post || "").slice(0, 80)}…”</p>}
                                </>
                              ) : (
                                <p className="text-xs leading-5 text-mutedText">No live Meta data yet. Connect an account to ground answers in Graph API — otherwise the assistant works off general best practices only.</p>
                              )}
                              <p className="text-[10px] text-faintText">Sources are live Meta Graph API only. <button onClick={() => { const q = encodeURIComponent("Explain postingData and engagementData from my analytics in plain English with next steps."); setInput(decodeURIComponent(q)); textareaRef.current?.focus(); }} className="inline-flex min-h-[32px] items-center underline decoration-dotted hover:text-ink">Explain my charts</button> • <button onClick={() => setShowSources((s) => ({ ...s, [index]: false }))} className="inline-flex min-h-[32px] items-center underline decoration-dotted">Close</button></p>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </motion.div>
            ))}
          </AnimatePresence>
          <div ref={bottomRef} />
        </div>

        {/* Input area */}
        <div className="shrink-0 border-t border-borderSoft p-3 sm:p-4">
          {persistenceWarning && (
            <p role="status" className="mb-3 flex items-center gap-1.5 rounded-xl border border-[var(--warn)] bg-[var(--warn-soft)] px-3 py-2 text-xs text-warning-ink">
              <CloudOff aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              Saving is temporarily unavailable — replies still work, but this conversation won&apos;t appear in your history.
            </p>
          )}
          <div
            role="group"
            aria-label="Suggested prompts"
            className="chat-prompt-strip mb-2 flex flex-nowrap gap-2 overflow-x-auto overscroll-x-contain pb-1"
          >
            {prompts.map((prompt) => (
              <motion.button
                key={prompt}
                whileHover={{ y: -2 }}
                whileTap={{ scale: 0.95 }}
                transition={SPRING_SOFT}
                className="shrink-0 whitespace-nowrap rounded-full border border-borderSoft px-3 py-1.5 text-xs text-mutedText transition-colors duration-150 hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                onClick={() => {
                  setInput(prompt);
                  textareaRef.current?.focus();
                }}
              >
                {prompt}
              </motion.button>
            ))}
          </div>

          {imagePreview && (
            <div className="mb-2 flex items-start gap-2">
              <div className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  width={64}
                  height={64}
                  src={imagePreview}
                  alt="Preview of the image you attached"
                  className="h-16 w-16 rounded-xl border border-borderSoft object-cover"
                />
                <button
                  type="button"
                  onClick={removeImage}
                  aria-label="Remove attached image"
                  className="absolute -right-2 -top-2 grid h-7 w-7 touch-manipulation place-items-center rounded-full bg-ink text-background transition hover:bg-danger focus-visible:ring-2 focus-visible:ring-danger/50 focus-visible:outline-none"
                >
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="mt-1 text-xs text-mutedText">Image attached — the assistant will analyse it</p>
            </div>
          )}
          {imageError && (
            <p role="alert" className="mb-2 text-xs text-danger">{imageError}</p>
          )}

          {geminiStatus === null && !geminiStatusFailed && (
            <p className="mb-2 text-xs text-mutedText" role="status">Checking AI access…</p>
          )}
          {geminiStatusFailed && (
            <p className="mb-2 rounded-xl border border-danger/25 bg-danger/5 px-3 py-2 text-xs text-danger" role="alert">
              Could not check AI access. Refresh this page to try again.
            </p>
          )}
          {geminiStatus && !geminiStatus.paidServiceReady && (
            <p className="mb-2 rounded-xl border border-borderSoft bg-surface px-3 py-2 text-xs leading-5 text-mutedText" role="status">
              AI features are unavailable until EduVerse confirms an active paid Gemini API project.
            </p>
          )}
          {geminiStatus?.paidServiceReady && !geminiStatus.adultConfirmed && (
            <div className="mb-2 flex flex-col gap-2 rounded-xl border border-primary/25 bg-accent-soft px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs leading-5 text-mutedText">EduVerse AI is for adults 18 and older. Confirm your age to continue.</p>
              <Button className="shrink-0" disabled={confirmingAdult} onClick={() => void confirmAdultUse()} size="sm" type="button" variant="secondary">
                {confirmingAdult ? "Saving…" : "I’m 18 or older"}
              </Button>
              {adultConfirmError && <p className="text-xs text-danger" role="alert">{adultConfirmError}</p>}
            </div>
          )}

          {recorder.state === "recording" && (
            <div className="mb-2 flex items-center gap-3 rounded-2xl border border-primary/40 bg-accent-soft px-3 py-2" role="status">
              <LevelMeter onLevel={recorder.onLevel} />
              <span className="shrink-0 text-xs font-medium tabular-nums text-mutedText">
                {Math.floor(recorder.seconds / 60)}:{String(recorder.seconds % 60).padStart(2, "0")} · max 1:00
              </span>
              <button
                type="button"
                onClick={recorder.cancel}
                className="min-h-[32px] rounded-full px-2.5 text-xs font-medium text-mutedText transition hover:text-danger focus-visible:ring-2 focus-visible:ring-danger/50 focus-visible:outline-none"
              >
                Cancel
              </button>
            </div>
          )}
          {(transcribing || voiceError || recorder.state === "denied" || recorder.state === "unsupported" || recorder.state === "error") && (
            <p role={voiceError || recorder.state === "denied" ? "alert" : "status"} className={`mb-2 text-xs ${voiceError || recorder.state === "denied" ? "text-danger" : "text-mutedText"}`}>
              {transcribing
                ? "Transcribing your recording…"
              : recorder.state === "denied"
                ? "Microphone access was blocked. Allow it in your browser settings and try again."
              : recorder.state === "unsupported"
                ? "Voice input needs a browser with microphone recording support."
              : recorder.state === "error"
                ? "Could not start the microphone. Check that no other app is using it."
              : voiceError}
            </p>
          )}

          <form className="flex items-end gap-2" onSubmit={handleSubmit}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={handleImageChange}
            />

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={!geminiAvailable}
              aria-label="Attach image"
              title="Attach image"
              className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full border border-borderSoft text-mutedText transition hover:border-primary hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ImageIcon aria-hidden="true" className="h-4 w-4" />
            </button>

            {recorder.state === "recording" ? (
              <button
                type="button"
                onClick={recorder.stop}
                aria-label="Stop recording and transcribe"
                title="Stop and transcribe"
                className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full bg-danger text-background transition hover:bg-danger/90 focus-visible:ring-2 focus-visible:ring-danger/50 focus-visible:outline-none"
              >
                <Square aria-hidden="true" className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void recorder.start()}
                disabled={transcribing || !geminiAvailable}
                aria-label="Record a voice message"
                title="Record a voice message"
                className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full border border-borderSoft text-mutedText transition hover:border-primary hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              >
                {transcribing ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Mic aria-hidden="true" className="h-4 w-4" />}
              </button>
            )}

            <label className="sr-only" htmlFor="chat-message">
              Ask EduVerse Assistant
            </label>
            <textarea
              ref={textareaRef}
              id="chat-message"
              rows={1}
              className="max-h-40 min-w-0 flex-1 resize-none rounded-2xl border border-borderSoft bg-surface px-4 py-3 text-sm text-ink outline-none transition-[border-color,box-shadow] placeholder:text-faintText focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-60"
              placeholder="Ask a question…"
              value={input}
              disabled={!geminiAvailable}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
            />

            <Button
              aria-label="Send message"
              disabled={!geminiAvailable || (!input.trim() && !imagePreview) || thinking}
              size="icon"
              type="submit"
              className="h-11 w-11 shrink-0 bg-ink text-background hover:bg-ink/90"
            >
              <Send aria-hidden="true" className="h-4 w-4" />
            </Button>
          </form>

          <div className="mt-2 flex min-w-0 items-center justify-center gap-1.5 text-[10px] text-faintText sm:text-center">
            <Globe aria-hidden="true" className="h-3 w-3" />
            <label className="sr-only" htmlFor="voice-language">Speech language for voice input</label>
            <select
              id="voice-language"
              value={languageCode}
              onChange={(e) => setLanguageCode(e.target.value)}
              className="max-w-[190px] cursor-pointer truncate rounded-md border border-transparent bg-transparent py-0.5 text-xs text-mutedText outline-none transition hover:border-borderSoft focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 sm:max-w-[220px] sm:text-[10px]"
            >
              {VOICE_LANGUAGES.map((language) => (
                <option key={language.code} value={language.code}>
                  {language.label}
                </option>
              ))}
            </select>
            <span aria-hidden="true" className="hidden sm:inline">·</span>
            <span className="hidden sm:inline">Voice transcription powered by Gemini 3.5 Transcribe</span>
          </div>
          <p className="mt-1 hidden text-center text-[10px] text-faintText sm:block">
            Enter to send · Shift+Enter for new line · Image, voice and read-aloud supported
          </p>
        </div>
      </section>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={`Delete “${pendingDelete?.title || "this conversation"}”?`}
        description="Its messages will be deleted too. This can’t be undone."
        confirmLabel="Delete conversation"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (target) void deleteConversation(target);
        }}
      />
    </div>
  );
}
