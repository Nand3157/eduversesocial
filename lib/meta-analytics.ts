import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import type { MetaAccount } from "@/lib/meta-api";
import { graphRequest, ThreadsService, type GraphBase } from "@/lib/meta-api";
import { MetaError } from "@/lib/meta-errors";
import { createClient } from "@/lib/supabase/server";
import { decrypt } from "@/lib/crypto";
import { encrypt } from "@/lib/crypto";
import { refreshInstagramLoginToken } from "@/lib/instagram-login";
import { mapLimit } from "@/lib/async";
import { hasInsightValues } from "@/lib/meta-insight-availability";
import { logger } from "@/lib/logger";
import { loadAccountTokens } from "@/lib/social-tokens";
import { computeBestTimes, describeBestWindow, normalizeContentType, normalizePlatform, type BestTimeResult, type TimedPost } from "@/lib/best-time";

export type AnalyticsPost = {
  id?: string;
  platform: string;
  post: string;
  date: string;
  likes: string;
  comments: string;
  shares: string;
  reach: string;
  /** "Live" is a real published post; "Draft" is a local CSV row; "Simulated" is sample data. */
  status: "Live" | "Draft" | "Simulated";
  /** ISO timestamp from Meta when available — powers best-time predictions. */
  timestamp?: string;
  permalink?: string;
  /** Normalized content type (IMAGE | VIDEO | CAROUSEL | TEXT) when known. */
  mediaType?: string;
  /** Human account label for per-account breakdowns. */
  accountLabel?: string;
  /** Meta account id used to filter account-specific timing evidence. */
  accountId?: string;
};

export type AnalyticsSnapshot = {
  success: boolean;
  live: boolean;
  postDataVersion?: number;
  cached?: boolean;
  accounts: MetaAccount[];
  metrics: Array<{ label: string; value: number | null; suffix: string; detail: string }>;
  engagementData: Array<{ label: string; engagement: number; comments: number }>;
  platformBreakdown: Array<{ name: string; value: number }>;
  postingData: Array<{ label: string; value: number }>;
  growthData: Array<{ label: string; followers: number }>;
  sentimentData: Array<{ label: string; score: number }>;
  recentPosts: AnalyticsPost[];
  memoryItems: string[];
  recommendations: Array<[string, string, string]>;
  /** Per-post timing signals backing best-time predictions (UTC ISO). */
  timingSignals?: TimedPost[];
  /** Best-time-to-post windows in UTC (client re-buckets per timezone). */
  bestTimes?: BestTimeResult;
  error?: string;
};

type StoredAccount = {
  id: string;
  external_id: string | null;
  display_name: string | null;
  username: string | null;
  avatar_url: string | null;
  platform: string;
  parent_account_id: string | null;
  encrypted_token: string | null;
  scopes: string[];
  status: "active" | "expired" | "permission_required" | "disconnected";
  token_expires_at: string | null;
  created_at: string;
};

type InsightRow = {
  name: string;
  values?: Array<{ value?: InsightValue; end_time?: string }>;
};

type InsightValue = number | Record<string, number>;

type GraphPost = {
  id: string;
  caption?: string;
  message?: string;
  timestamp?: string;
  created_time?: string;
  permalink?: string;
  permalink_url?: string;
  media_type?: string;
  like_count?: number;
  comments_count?: number;
  shares?: { count?: number };
  likes?: { summary?: { total_count?: number } };
  comments?: { summary?: { total_count?: number } };
};

const emptyAnalytics = (error: string): AnalyticsSnapshot => ({
  success: false,
  live: false,
  accounts: [],
  metrics: [],
  engagementData: [],
  platformBreakdown: [],
  postingData: [],
  growthData: [],
  sentimentData: [],
  recentPosts: [],
  memoryItems: [],
  recommendations: [],
  timingSignals: [],
  bestTimes: { timezone: "UTC", sampleSize: 0, windows: [], byPlatform: {}, byContentType: {}, byAccount: [], confidence: "low", reason: error },
  error
});

/** Graph API call returning the `data` envelope. Tokens travel in the Authorization header, never the URL. */
async function graphData<T>(token: string, path: string, signal?: AbortSignal, base: GraphBase = "facebook"): Promise<T> {
  const body = await graphRequest<{ data: T }>(base, path, token, { signal });
  return body.data;
}

function isTokenConfigured(token?: string) {
  return Boolean(token && token.length > 20);
}

function numericValue(value: InsightValue | undefined): number {
  if (typeof value === "number") return value;
  if (!value) return 0;
  return Object.values(value).reduce((total, item) => total + (Number(item) || 0), 0);
}

function sumInsight(rows: InsightRow[], names: string[]) {
  return rows.filter((row) => names.includes(row.name)).flatMap((row) => row.values ?? []).reduce((total, item) => total + numericValue(item.value), 0);
}

function compact(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function expandCompact(value: string) {
  const numeric = Number(value.replace(/[^0-9.]/g, ""));
  if (value.includes("M")) return numeric * 1_000_000;
  if (value.includes("K")) return numeric * 1_000;
  return numeric || 0;
}

/**
 * Prose about a post may only cite counters Meta actually returned. "—"
 * marks an unavailable counter, and interpolating it produced sentences like
 * "led the sample with — likes", which were then stored as memory and
 * notifications. Returns null when nothing is known.
 */
function postMetricSummary(post: AnalyticsPost): string | null {
  const parts = [
    [post.likes, "like"],
    [post.comments, "comment"],
    [post.shares, "share"]
  ]
    .filter(([value]) => value !== "—")
    .map(([value, label]) => `${value} ${label}${value === "1" ? "" : "s"}`);
  return parts.length ? new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(parts) : null;
}

/**
 * Sorts a date-keyed engagement map chronologically (most recent last, with
 * unknown-date entries treated as newest) and keeps the newest 14 days, then
 * formats the keys for display.
 */
function toEngagementTimeline(daily: Map<string, { engagement: number; comments: number }>) {
  return Array.from(daily, ([key, values]) => ({ key, ...values }))
    .sort((a, b) => (a.key === "recent" ? 1 : b.key === "recent" ? -1 : a.key.localeCompare(b.key)))
    .slice(-14)
    .map(({ key, engagement, comments }) => ({
      label: key === "recent" ? "Recent" : new Date(`${key}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      engagement,
      comments
    }));
}

function accountFromStored(row: StoredAccount): MetaAccount[] {
  return [{
    id: row.external_id ?? row.id,
    name: row.display_name ?? row.username ?? row.id,
    platform: row.platform as MetaAccount["platform"],
    handle: row.platform === "instagram" && row.username ? `@${row.username}` : row.display_name ?? row.id,
    avatarUrl: row.avatar_url ?? undefined,
    connectedAt: row.created_at ?? new Date().toISOString(),
    status: row.status === "expired" || row.status === "permission_required" || row.status === "disconnected" ? row.status : "active"
  }];
}

type ThreadsInsightsResult = {
  accounts: MetaAccount[];
  posts: AnalyticsPost[];
  timingSignals: TimedPost[];
  reach: number;
  hasReachData: boolean;
  engaged: number;
  hasEngagementData: boolean;
  followers: number;
  postingCount: number;
  engagementDaily: Array<{ key: string; engagement: number; comments: number }>;
};

const THREADS_METRICS = "views,likes,replies,reposts,quotes";

async function fetchThreadsAnalytics(token: string, signal?: AbortSignal): Promise<ThreadsInsightsResult> {
  const service = new ThreadsService(token, signal);
  const [profile, userInsights, posts] = await Promise.all([
    service.profile().catch(() => undefined),
    service.userInsights(`${THREADS_METRICS},followers_count`).catch(() => undefined),
    service.posts().catch(() => undefined)
  ]);
  const accounts: MetaAccount[] = profile
    ? [{
        id: profile.id,
        name: profile.name || profile.username || profile.id,
        platform: "threads",
        handle: profile.username ? `@${profile.username}` : profile.id,
        avatarUrl: profile.threads_profile_picture_url,
        connectedAt: new Date().toISOString(),
        status: "active"
      }]
    : [];

  const totalValues = new Map<string, number>();
  (userInsights?.data || []).forEach((row) => {
    totalValues.set(row.name, sumInsight([row], [row.name]));
  });

  // Per-post insight calls are fanned out with a small concurrency cap to avoid
  // tripping Meta's rate limits with a burst of parallel requests.
  const postsWithInsights = await mapLimit((posts?.data || []).slice(0, 25), 5, async (post) => {
    const insights = await service.mediaInsights(post.id, THREADS_METRICS).catch(() => undefined);
    const values = new Map<string, number>();
    (insights?.data || []).forEach((row) => values.set(row.name, sumInsight([row], [row.name])));
    return { post, values };
  });

  const postRows = postsWithInsights.map(({ post, values }): AnalyticsPost => {
    const likes = values.get("likes") ?? 0;
    const replies = values.get("replies") ?? 0;
    const shares = (values.get("reposts") ?? 0) + (values.get("quotes") ?? 0);
    const mediaType = normalizeContentType((post as { media_type?: string }).media_type ?? "TEXT");
    const accountLabel = profile?.username ? `@${profile.username}` : profile?.name ?? "Threads";
    return {
      id: post.id,
      platform: "Threads",
      post: post.text || "Untitled thread",
      date: post.timestamp ? new Date(post.timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—",
      likes: compact(likes),
      comments: compact(replies),
      shares: compact(shares),
      reach: compact(values.get("views") ?? 0),
      status: "Live",
      timestamp: post.timestamp,
      permalink: post.permalink,
      mediaType,
      accountLabel
    };
  });

  const timingSignals: TimedPost[] = postsWithInsights
    .filter(({ post }) => Boolean(post.timestamp))
    .map(({ post, values }) => {
      const likes = values.get("likes") ?? 0;
      const replies = values.get("replies") ?? 0;
      const shares = (values.get("reposts") ?? 0) + (values.get("quotes") ?? 0);
      return {
        timestamp: post.timestamp!,
        platform: "threads",
        engagement: likes + replies + shares,
        likes,
        comments: replies,
        shares,
        mediaType: normalizeContentType((post as { media_type?: string }).media_type ?? "TEXT"),
        accountId: profile?.id ?? "threads",
        accountLabel: profile?.username ? `@${profile.username}` : profile?.name ?? "Threads"
      };
    });

  // Keyed by ISO date (not a formatted label) so entries can be merged and
  // sorted reliably across platforms; "recent" is a fallback for missing
  // timestamps that sorts last (newest).
  const daily = new Map<string, { engagement: number; comments: number }>();
  postsWithInsights.forEach(({ post, values }) => {
    const key = post.timestamp ? post.timestamp.slice(0, 10) : "recent";
    const current = daily.get(key) ?? { engagement: 0, comments: 0 };
    current.engagement += (values.get("likes") ?? 0) + (values.get("replies") ?? 0) + (values.get("reposts") ?? 0) + (values.get("quotes") ?? 0);
    current.comments += values.get("replies") ?? 0;
    daily.set(key, current);
  });

  return {
    accounts,
    posts: postRows,
    timingSignals,
    reach: totalValues.get("views") ?? postRows.reduce((total, row) => total + expandCompact(row.reach), 0),
    hasReachData: totalValues.has("views") || postsWithInsights.some(({ values }) => values.has("views")),
    engaged: (totalValues.get("likes") ?? 0) + (totalValues.get("replies") ?? 0) + (totalValues.get("reposts") ?? 0) + (totalValues.get("quotes") ?? 0),
    hasEngagementData: ["likes", "replies", "reposts", "quotes"].some((name) => totalValues.has(name)) || postsWithInsights.some(({ values }) => ["likes", "replies", "reposts", "quotes"].some((name) => values.has(name))),
    followers: totalValues.get("followers_count") ?? 0,
    postingCount: (posts?.data || []).length,
    engagementDaily: Array.from(daily, ([key, values]) => ({ key, ...values }))
  };
}

async function readAnalyticsCache(supabase: SupabaseClient, accountId: string | null) {
  if (!accountId) return null;
  const today = new Date().toISOString().slice(0, 10);
  const { data } = await supabase
    .from("analytics_cache")
    .select("payload")
    .eq("social_account_id", accountId)
    .eq("metric_date", today)
    .maybeSingle();
  const payload = data?.payload as AnalyticsSnapshot | undefined;
  // Snapshots that carry an error (e.g. a metric Graph API rejected) are
  // treated as stale: serving them would replay the failure for a whole day.
  // Payloads predating best-time signals are also treated as stale so the
  // next read recomputes timing windows instead of serving a day of empties.
  if (payload && payload.success && !payload.error) {
    if (!payload.bestTimes || !payload.timingSignals || payload.postDataVersion !== 2) return null;
    return payload;
  }
  return null;
}

async function writeAnalyticsCache(supabase: SupabaseClient, accountId: string | null, snapshot: AnalyticsSnapshot) {
  if (!accountId || !snapshot.live) return;
  const today = new Date().toISOString().slice(0, 10);
  // The table's unique key is (social_account_id, metric_date); upserting on
  // the primary key instead would hit that constraint and silently fail on
  // every write after the first one of the day.
  await supabase.from("analytics_cache").upsert(
    { social_account_id: accountId, metric_date: today, payload: snapshot },
    { onConflict: "social_account_id,metric_date" }
  );
}

type StoredMemory = { category: string; content: string; updated_at: string };

function stableMemoryId(workspaceId: string, category: string) {
  const hex = createHash("sha256").update(`${workspaceId}:${category}`).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

async function readWorkspaceMemory(supabase: SupabaseClient, workspaceId: string): Promise<StoredMemory[]> {
  const { data, error } = await supabase
    .from("memory")
    .select("category,content,updated_at")
    .eq("workspace_id", workspaceId)
    .order("updated_at", { ascending: false })
    .limit(50);
  if (error) {
    logger.warn("analytics_memory_read_failed", { reason: error.message });
    return [];
  }
  return (data ?? []) as StoredMemory[];
}

async function saveWorkspaceMemory(
  supabase: SupabaseClient,
  workspaceId: string,
  signals: Array<{ category: string; content: string; confidence: number; source: Record<string, unknown> }>
) {
  if (!signals.length) return;
  const { data: previous, error: readError } = await supabase
    .from("memory")
    .select("category,content")
    .eq("workspace_id", workspaceId)
    .in("category", signals.map((signal) => signal.category));
  if (readError) logger.warn("analytics_memory_compare_failed", { reason: readError.message });
  const oldContent = new Map((previous ?? []).map((row) => [row.category as string, row.content as string]));
  const changed = signals.filter((signal) => oldContent.get(signal.category) !== signal.content);
  const observedAt = new Date().toISOString();
  const { error } = await supabase.from("memory").upsert(
    signals.map((signal) => ({
      id: stableMemoryId(workspaceId, signal.category),
      workspace_id: workspaceId,
      category: signal.category,
      content: signal.content,
      confidence: signal.confidence,
      source: { ...signal.source, observed_at: observedAt },
      updated_at: observedAt
    })),
    { onConflict: "id" }
  );
  if (error) logger.warn("analytics_memory_write_failed", { reason: error.message });
  if (!error && changed.length) {
    const { error: notificationError } = await supabase.from("notifications").upsert(
      changed.map((signal) => ({
        id: stableMemoryId(workspaceId, `notification:${signal.category}:${signal.content}`),
        workspace_id: workspaceId,
        type: "analytics_signal",
        title: "Audience signal updated",
        body: signal.content,
        read_at: null,
        updated_at: observedAt
      })),
      { onConflict: "id", ignoreDuplicates: true }
    );
    if (notificationError) logger.warn("analytics_notification_write_failed", { reason: notificationError.message });
  }
}

async function markPermissionRequired(supabase: SupabaseClient | null, workspaceId: string | undefined, account: StoredAccount) {
  account.status = "permission_required";
  if (!supabase || !workspaceId) return;
  const { error } = await supabase.from("social_accounts")
    .update({ status: "permission_required" })
    .eq("id", account.id)
    .eq("workspace_id", workspaceId);
  if (error) logger.warn("meta_account_permission_status_failed", { accountId: account.id, reason: error.message });
}

function withStoredMemory(snapshot: AnalyticsSnapshot, rows: StoredMemory[]): AnalyticsSnapshot {
  return { ...snapshot, memoryItems: rows.map((row) => row.content) };
}

export async function fetchMetaAnalytics(token?: string, bypassCache = false, authenticatedUserId?: string, signal?: AbortSignal, cacheOnly = false, selectedAccountId?: string): Promise<AnalyticsSnapshot> {
  const supabase = await createClient();
  let member: { workspace_id: string } | null = null;
  let stored: StoredAccount[] = [];
  let selectedAccount: StoredAccount | undefined;
  let savedMemory: StoredMemory[] = [];
  if (supabase) {
    const userId = authenticatedUserId ?? (await supabase.auth.getUser()).data.user?.id;
    if (userId) {
      const { data: membership } = await supabase.from("workspace_members").select("workspace_id").eq("user_id", userId).limit(1).maybeSingle();
      member = membership || null;
      if (member) {
        const [accountsResult, memory] = await Promise.all([
          supabase.from("social_accounts")
            .select("id,external_id,display_name,username,avatar_url,platform,parent_account_id,scopes,status,token_expires_at,created_at")
            .eq("workspace_id", member.workspace_id)
            .neq("status", "disconnected")
            .order("created_at", { ascending: true }),
          readWorkspaceMemory(supabase, member.workspace_id)
        ]);
        const rows = accountsResult.data;
        const workspaceAccounts = (rows ?? []) as StoredAccount[];
        // Token ciphertext is service-role-only (migration 20261110120000), so
        // hydrate it for exactly the rows this workspace just returned.
        const accountTokens = await loadAccountTokens(member.workspace_id, workspaceAccounts.map((row) => row.id));
        for (const row of workspaceAccounts) row.encrypted_token = accountTokens.get(row.id) ?? null;
        if (selectedAccountId) {
          selectedAccount = workspaceAccounts.find((row) => row.id === selectedAccountId || row.external_id === selectedAccountId);
          if (!selectedAccount) {
            return withStoredMemory({ ...emptyAnalytics("That Meta account is not connected to this workspace."), accounts: workspaceAccounts.flatMap(accountFromStored) }, memory);
          }
          stored = selectedAccount.platform === "instagram" && selectedAccount.parent_account_id
            ? [...workspaceAccounts.filter((row) => row.id === selectedAccount!.parent_account_id && row.platform === "facebook"), selectedAccount]
            : [selectedAccount];
        } else {
          stored = workspaceAccounts;
        }
        savedMemory = memory;
      }
    }
  }

  const cacheAccountId = selectedAccountId ? null : stored.find((row) => row.status === "active" && row.encrypted_token)?.id ?? null;
  if (!bypassCache) {
    const cached = await readAnalyticsCache(supabase!, cacheAccountId);
    if (cached) {
      // The aggregate snapshot is stored under the first account's cache key.
      // A newly connected account must invalidate that old workspace snapshot.
      const currentAccountIds = stored.map((row) => row.external_id ?? row.id).sort();
      const cachedAccountIds = cached.accounts.map((account) => account.id).sort();
      const accountSetMatches = currentAccountIds.length === cachedAccountIds.length
        && currentAccountIds.every((id, index) => id === cachedAccountIds[index]);
      if (accountSetMatches) return withStoredMemory({ ...cached, cached: true }, savedMemory);
    }
  }
  if (cacheOnly) {
    return withStoredMemory({ ...emptyAnalytics("Live analytics are not cached yet."), accounts: selectedAccount ? [selectedAccount].flatMap(accountFromStored) : stored.flatMap(accountFromStored) }, savedMemory);
  }

  // Accounts store integration-specific tokens, so insights are fetched per
  // node with that node's own token. There is deliberately no /me/accounts
  // enumeration: that user-scoped endpoint cannot be called with a Page token.
  const tokens = new Map<string, string>();
  for (const row of stored) {
    if (row.status !== "active" || !row.encrypted_token) continue;
    try {
      let accountToken = decrypt(row.encrypted_token);
      if (row.platform === "instagram" && row.scopes?.includes("instagram_business_basic")) {
        const refreshed = await refreshInstagramLoginToken(accountToken, row.token_expires_at).catch(() => null);
        if (refreshed) {
          accountToken = refreshed.token;
          row.token_expires_at = refreshed.expiresAt;
          await supabase?.from("social_accounts").update({ encrypted_token: encrypt(accountToken), token_expires_at: refreshed.expiresAt }).eq("id", row.id);
        }
      }
      tokens.set(row.id, accountToken);
    } catch {
      // Unreadable token: the account is skipped below instead of failing the
      // whole snapshot. A spike here is itself a security signal (wrong or
      // rotated ENCRYPTION_KEY), so record it.
      logger.warn("analytics_token_decrypt_skipped", { accountId: row.id, platform: row.platform });
    }
  }
  if (!isTokenConfigured(token) && tokens.size === 0) {
    const missingPageAccess = stored.some((row) => row.status === "permission_required");
    const missingOrExpiredToken = stored.some((row) => row.status === "expired");
    const message = missingPageAccess
      ? "Meta denied access to this Page. Check the Graph API error, the tester's Page ANALYZE, MODERATE, or MANAGE task, the required permission grant, and the tester's app role, then reconnect."
      : missingOrExpiredToken
        ? "The saved Meta access token has expired. Reconnect the affected account."
        : "Connect Meta to load live analytics.";
    return withStoredMemory({ ...emptyAnalytics(message), accounts: selectedAccount ? [selectedAccount].flatMap(accountFromStored) : stored.flatMap(accountFromStored) }, savedMemory);
  }

  try {
    const accounts = selectedAccount ? [selectedAccount].flatMap(accountFromStored) : stored.flatMap(accountFromStored);
    const errors: string[] = [];
    if ((!selectedAccount || selectedAccount.platform === "facebook") && stored.some((row) => row.platform === "facebook" && row.status === "active" && !row.scopes?.includes("pages_read_engagement"))) {
      errors.push("This Meta connection has no recorded pages_read_engagement grant. Reconnect Meta and approve Page read access.");
    }
    if ((!selectedAccount || selectedAccount.platform === "facebook") && stored.some((row) => row.platform === "facebook" && row.status === "active" && !row.scopes?.includes("read_insights"))) {
      errors.push("Facebook Page views and engagement require the read_insights permission. Reconnect Meta and approve Page insights access; post and account data can still load meanwhile.");
    }

    const threadsPromise = (async () => {
      const threadsAccount = stored.find((row) => row.platform === "threads" && row.status === "active");
      if (!threadsAccount?.encrypted_token || (threadsAccount.token_expires_at && new Date(threadsAccount.token_expires_at) <= new Date())) return null;
      try { return await fetchThreadsAnalytics(decrypt(threadsAccount.encrypted_token), signal); }
      catch (error) { errors.push(error instanceof Error ? error.message : "Threads insights unavailable."); return null; }
    })();

    const pageResults = await Promise.all(stored.filter((row) => (row.platform === "facebook" || row.platform === "instagram" && !row.parent_account_id) && row.external_id && (tokens.has(row.id) || selectedAccount?.platform === "instagram" && tokens.has(selectedAccount.id)) && (!selectedAccount || selectedAccount.platform === "facebook" || selectedAccount.platform === "instagram" && (selectedAccount.parent_account_id === row.id || selectedAccount.id === row.id))).map(async (row) => {
      const isInstagramAccount = row.platform === "instagram";
      const selectedInstagramOnly = selectedAccount?.platform === "instagram";
      const pageToken = (tokens.get(row.id) ?? (selectedInstagramOnly && selectedAccount ? tokens.get(selectedAccount.id) : undefined))!;
      const instagramChildren = isInstagramAccount
        ? [row]
        : stored.filter((child) => child.platform === "instagram" && child.parent_account_id === row.id && child.external_id && (!selectedAccount || selectedInstagramOnly && child.id === selectedAccount.id));
      const [pageViews, pageEngagement, pagePosts, pageFans, childResults] = await Promise.all([
        // Isolate metrics: Meta can reject one metric while returning another.
        // A combined request turns that partial failure into two empty cards.
        selectedInstagramOnly || isInstagramAccount ? Promise.resolve([] as InsightRow[]) : graphData<InsightRow[]>(pageToken, `${row.external_id!}/insights?metric=page_media_view&period=day&date_preset=last_28d`, signal).catch((error) => { errors.push(`Facebook Page media views: ${error instanceof Error ? error.message : "unavailable."}`); return []; }),
        selectedInstagramOnly || isInstagramAccount ? Promise.resolve([] as InsightRow[]) : graphData<InsightRow[]>(pageToken, `${row.external_id!}/insights?metric=page_post_engagements&period=day&date_preset=last_28d`, signal).catch((error) => { errors.push(`Facebook Page engagement insights: ${error instanceof Error ? error.message : "unavailable."}`); return []; }),
        // Keep the post feed request limited to fields this token can read.
        // Reaction/comment totals are loaded separately below so an unavailable
        // engagement edge never makes the whole Page feed disappear.
        (selectedInstagramOnly || isInstagramAccount ? Promise.resolve([] as GraphPost[]) : graphData<GraphPost[]>(pageToken, `${row.external_id!}/posts?fields=id,message,created_time,permalink_url,shares&limit=25`, signal)).catch(async (error) => {
          errors.push(`Facebook Page posts: ${error instanceof Error ? error.message : "unavailable."}`);
          if (error instanceof MetaError && error.code === "META_PERMISSION_ERROR") await markPermissionRequired(supabase, member?.workspace_id, row);
          return [];
        }),
        // Profile fields (fan_count, followers_count) return a flat object,
        // not a {data: [...]} envelope — graphData unwraps the envelope, so
        // these must go through graphRequest directly.
        (selectedInstagramOnly || isInstagramAccount ? Promise.resolve({} as { fan_count?: number }) : graphRequest<{ fan_count?: number }>("facebook", `${row.external_id!}?fields=fan_count`, pageToken, { signal })).catch((): { fan_count?: number } => ({})),
        Promise.all(instagramChildren.map(async (child) => {
          const childToken = tokens.get(child.id) ?? pageToken;
          const graphBase: GraphBase = child.scopes?.includes("instagram_business_basic") ? "instagram" : "facebook";
          const [insights, media, profile] = await Promise.all([
            graphData<InsightRow[]>(childToken, `${child.external_id!}/insights?metric=reach,accounts_engaged,total_interactions&period=day&date_preset=last_28d`, signal, graphBase).catch((error) => { errors.push(error instanceof Error ? error.message : "Instagram insights unavailable."); return []; }),
            graphData<GraphPost[]>(childToken, `${child.external_id!}/media?fields=id,caption,media_type,timestamp,permalink,like_count,comments_count&limit=25`, signal, graphBase).catch(async (error) => {
              errors.push(`Instagram media for ${child.username ? `@${child.username}` : child.display_name ?? child.external_id}: ${error instanceof Error ? error.message : "unavailable."}`);
              if (error instanceof MetaError && error.code === "META_PERMISSION_ERROR") await markPermissionRequired(supabase, member?.workspace_id, child);
              return [];
            }),
            graphRequest<{ followers_count?: number }>(graphBase, `${child.external_id!}?fields=followers_count`, childToken, { signal }).catch((): { followers_count?: number } => ({})),
          ]);
          return { insights, media, followers: profile.followers_count, account: child };
        }))
      ]);
      const pagePostsWithCounts = await mapLimit(pagePosts, 3, async (post) => {
        const [likes, comments] = await Promise.all([
          graphRequest<{ summary?: { total_count?: number } }>("facebook", `${post.id}/reactions?type=LIKE&limit=0&summary=true`, pageToken, { signal }).catch((error) => { errors.push(`Facebook post likes: ${error instanceof Error ? error.message : "unavailable."}`); return undefined; }),
          graphRequest<{ summary?: { total_count?: number } }>("facebook", `${post.id}/comments?limit=0&summary=true`, pageToken, { signal }).catch((error) => { errors.push(`Facebook post comments: ${error instanceof Error ? error.message : "unavailable."}`); return undefined; })
        ]);
        return {
          ...post,
          like_count: post.like_count ?? likes?.summary?.total_count,
          comments_count: post.comments_count ?? comments?.summary?.total_count
        };
      });
      return {
        pageInsights: [...pageViews, ...pageEngagement],
        pagePosts: pagePostsWithCounts.map((post) => ({ post, accountId: row.id, accountLabel: row.display_name ?? row.external_id! })),
        instagramPosts: childResults.flatMap((result) => result.media.map((post) => ({ post, accountId: result.account.id, accountLabel: result.account.username ? `@${result.account.username}` : result.account.display_name ?? result.account.external_id! }))),
        instagramInsights: childResults.flatMap((result) => result.insights),
        pageLabel: row.display_name ?? row.external_id!,
        fanCount: pageFans.fan_count,
        instagramFollowers: instagramChildren.map((child, index) => ({ label: child.username ? `@${child.username}` : child.display_name ?? child.external_id!, followers: childResults[index]?.followers })).filter((item): item is { label: string; followers: number } => item.followers !== undefined)
      };
    }));
    const threads = await threadsPromise;

    const insightGroups = pageResults.flatMap((result) => [
      { platform: "Facebook Pages", rows: result.pageInsights },
      { platform: "Instagram Business", rows: result.instagramInsights }
    ]);
    if (threads) insightGroups.push({ platform: "Threads", rows: [] });
    const allRows = insightGroups.flatMap((group) => group.rows);
    const reach = sumInsight(allRows, ["page_media_view", "reach"]) + (threads?.reach ?? 0);
    // One metric per platform: page_post_engagements counts every engagement on
    // a Page's posts, total_interactions every interaction on Instagram posts.
    // accounts_engaged counts *unique* people who engaged, so summing both
    // families would roughly double-count the same actions. Reach is derived
    // from page_media_view, which measures displayed/played Page content rather
    // than profile visits. Legacy impression metrics are deprecated by Meta.
    const engaged = sumInsight(allRows, ["page_post_engagements", "total_interactions"]) + (threads?.engaged ?? 0);
    const hasReachData = hasInsightValues(allRows, ["page_media_view", "reach"]) || Boolean(threads?.hasReachData);
    const pageInsightsNeedAudience = pageResults.some((result) => result.fanCount !== undefined && result.fanCount < 100);
    const hasEngagementData = hasInsightValues(allRows, ["page_post_engagements", "total_interactions"]) || Boolean(threads?.hasEngagementData);
    const postCount = pageResults.reduce((total, result) => total + result.pagePosts.length + result.instagramPosts.length, 0) + (threads?.postingCount ?? 0);

    const daily = new Map<string, { engagement: number; comments: number }>();
    allRows.filter((row) => ["page_post_engagements", "total_interactions"].includes(row.name)).forEach((row) => {
      (row.values ?? []).forEach((item) => {
        const key = item.end_time ? item.end_time.slice(0, 10) : "recent";
        const current = daily.get(key) ?? { engagement: 0, comments: 0 };
        current.engagement += numericValue(item.value);
        daily.set(key, current);
      });
    });
    (threads?.engagementDaily ?? []).forEach((item) => {
      const current = daily.get(item.key) ?? { engagement: 0, comments: 0 };
      current.engagement += item.engagement;
      current.comments += item.comments;
      daily.set(item.key, current);
    });

    const platformTotals = insightGroups.map((group) => ({ name: group.platform, value: sumInsight(group.rows, ["page_post_engagements", "total_interactions"]) + (group.platform === "Threads" ? (threads?.engaged ?? 0) : 0) }));
    const platformTotal = platformTotals.reduce((total, item) => total + item.value, 0);
    const postTimestamp = (post: GraphPost) => post.timestamp ?? post.created_time;
    const posts = [
      ...pageResults.flatMap((result) => [
        ...result.pagePosts.map(({ post, accountId, accountLabel }) => ({ post, accountId, platform: "Facebook Pages" as const, accountLabel, mediaType: "TEXT" as const })),
        ...result.instagramPosts.map(({ post, accountId, accountLabel }) => ({ post, accountId, platform: "Instagram Business" as const, accountLabel, mediaType: normalizeContentType(post.media_type) }))
      ]).map(({ post, accountId, platform, accountLabel, mediaType }): AnalyticsPost => {
        const iso = postTimestamp(post);
        const likes = post.like_count ?? post.likes?.summary?.total_count;
        const comments = post.comments_count ?? post.comments?.summary?.total_count;
        return {
          id: post.id,
          platform,
          post: post.caption || post.message || "Untitled post",
          date: iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—",
          likes: platform === "Facebook Pages" && likes === undefined ? "—" : compact(likes ?? 0),
          comments: platform === "Facebook Pages" && comments === undefined ? "—" : compact(comments ?? 0),
          shares: compact(post.shares?.count ?? 0),
          reach: "—",
          status: "Live",
          timestamp: iso,
          permalink: post.permalink_url ?? post.permalink,
          mediaType,
          accountLabel,
          accountId
        };
      }),
      ...(threads?.posts ?? [])
    ];
    const topPost = [...posts].sort((a, b) => {
      const score = (post: AnalyticsPost) => expandCompact(post.likes) + expandCompact(post.comments) + expandCompact(post.shares);
      return score(b) - score(a);
    })[0];
    const topPostSummary = topPost ? postMetricSummary(topPost) : null;

    // Timing signals for best-time predictions: one entry per post that
    // carries a usable timestamp, tagged by account + platform + content type.
    const timingSignals: TimedPost[] = [
      ...pageResults.flatMap((result) => [
        ...result.pagePosts.map(({ post, accountId, accountLabel }) => {
          const iso = postTimestamp(post);
          if (!iso) return null;
          const likes = post.like_count ?? post.likes?.summary?.total_count ?? 0;
          const comments = post.comments_count ?? post.comments?.summary?.total_count ?? 0;
          const shares = post.shares?.count ?? 0;
          return { timestamp: iso, platform: "facebook", engagement: likes + comments + shares, likes, comments, shares, mediaType: "TEXT", accountId, accountLabel } as TimedPost;
        }),
        ...result.instagramPosts.map(({ post, accountId, accountLabel }) => {
          const iso = post.timestamp;
          if (!iso) return null;
          const likes = post.like_count ?? 0;
          const comments = post.comments_count ?? 0;
          return { timestamp: iso, platform: "instagram", engagement: likes + comments, likes, comments, shares: 0, mediaType: normalizeContentType(post.media_type), accountId, accountLabel } as TimedPost;
        })
      ]).filter((signal): signal is TimedPost => signal !== null),
      ...(threads?.timingSignals ?? [])
    ];

    // Server baseline is UTC; the client re-buckets the same signals into the
    // viewer's timezone for display and scheduling without another fetch.
    const bestTimes = computeBestTimes(timingSignals, { timezone: "UTC", topN: 5 });

const followers = [
      ...pageResults.flatMap((result) => result.fanCount !== undefined ? [{ label: result.pageLabel, followers: result.fanCount }] : []),
      ...pageResults.flatMap((result) => result.instagramFollowers),
      ...(threads?.followers ? [{ label: "Threads", followers: threads.followers }] : [])
    ];

    const metrics = [
      { label: "Views (28d)", value: hasReachData ? reach : null, suffix: "", detail: hasReachData ? "Live Meta Graph data" : pageInsightsNeedAudience ? "Meta Page insights require at least 100 Page likes" : "No view insight data returned by Meta" },
      { label: "Engagement (28d)", value: hasEngagementData ? engaged : null, suffix: "", detail: hasEngagementData ? "Live Meta Graph data" : pageInsightsNeedAudience ? "Meta Page insights require at least 100 Page likes" : "No engagement insight data returned by Meta" },
      { label: "Published posts", value: postCount, suffix: "", detail: "Returned by Meta" },
      { label: "Engagement rate", value: hasReachData && hasEngagementData && reach > 0 ? Number(((engaged / reach) * 100).toFixed(1)) : null, suffix: "%", detail: hasReachData && hasEngagementData && reach > 0 ? "Calculated from Meta data" : "Requires view and engagement insights" }
    ];

    const bestTimeMemory = bestTimes.windows.length
      ? `Best posting window (UTC): ${describeBestWindow(bestTimes.windows[0]!, "UTC", bestTimes.sampleSize)}`
      : `Not enough timed history for posting-window predictions (${bestTimes.sampleSize} timed posts, need 5+).`;

    const bestTimeRecs: Array<[string, string, string]> = bestTimes.windows.slice(0, 2).map((window) => {
      const platformLabel = (() => {
        // Attribute the window to the platform/content slice that produced it
        // when the top overall bucket is dominated by one surface; otherwise
        // keep it account-agnostic so we never over-claim provenance.
        const platforms = [...new Set(timingSignals.map((s) => normalizePlatform(s.platform)).filter(Boolean))];
        return platforms.length === 1 ? `${platforms[0]![0]!.toUpperCase()}${platforms[0]!.slice(1)}` : "All connected accounts";
      })();
      return [
        `Post on ${window.label} (${platformLabel})`,
        `Best window · ${bestTimes.confidence} confidence · ${bestTimes.sampleSize} timed posts`,
        `Posts published around ${window.label} UTC averaged ${window.avgEngagement} engagement across ${window.postCount} posts (score ${window.score}/100). Schedule the next ${platformLabel === "All connected accounts" ? "post" : platformLabel + " post"} at the upcoming ${window.label} slot and compare.`
      ];
    });

    const snapshotAccounts = [...accounts, ...(threads?.accounts ?? [])].filter((account, index, all) =>
      all.findIndex((candidate) => candidate.platform === account.platform && candidate.id === account.id) === index
    );

    const snapshot: AnalyticsSnapshot = {
      success: true,
      live: true,
      postDataVersion: 2,
      accounts: snapshotAccounts,
      metrics,
      engagementData: toEngagementTimeline(daily),
      platformBreakdown: platformTotal ? platformTotals.map((item) => ({ name: item.name, value: Math.round((item.value / platformTotal) * 100) })).filter((item) => item.value > 0) : [],
      postingData: [
        { label: "Instagram", value: pageResults.reduce((total, result) => total + result.instagramPosts.length, 0) },
        { label: "Facebook", value: pageResults.reduce((total, result) => total + result.pagePosts.length, 0) },
        ...(threads?.postingCount ? [{ label: "Threads", value: threads.postingCount }] : [])
      ].filter((item) => item.value > 0),
      growthData: followers,
      sentimentData: [],
      recentPosts: posts.slice(0, 25),
      timingSignals,
      bestTimes,
      memoryItems: [
        accounts.length ? `${accounts.length} connected Meta account${accounts.length === 1 ? "" : "s"} returned by Graph API.` : "Meta returned no linked accounts for this token.",
        posts.length ? `The latest ${posts.length} returned post${posts.length === 1 ? "" : "s"} are available for analysis.` : "Meta returned no recent posts for the connected accounts.",
        topPostSummary ? `Highest recent interaction volume: ${topPostSummary}.` : "Interaction history will appear when Meta returns post data.",
        bestTimeMemory
      ],
      recommendations: [
        ...(topPost && topPostSummary ? [[
          "Review and repurpose the strongest recent Meta post",
          `Based on ${topPost.date}`,
          `This post led the returned sample with ${topPostSummary}. Use its topic and format as the next experiment.`
        ] as [string, string, string]] : []),
        ...bestTimeRecs
      ],
      ...(errors.length ? { error: [...new Set(errors)].slice(0, 3).join(" · ") } : {})
    };

    // Chat only waits briefly for live Meta context; do not continue with
    // background memory/cache writes after that request has timed out.
    if (signal?.aborted) return withStoredMemory(emptyAnalytics("Analytics context request timed out."), savedMemory);

    if (supabase && member && !selectedAccountId) {
      const source = { account_ids: stored.map((row) => row.id), sample_size: posts.length };
      await saveWorkspaceMemory(supabase, member.workspace_id, [
        ...(posts.length ? [{
          category: "content_activity",
          content: `${posts.length} recent post${posts.length === 1 ? "" : "s"} returned across ${accounts.length} connected account${accounts.length === 1 ? "" : "s"}.`,
          confidence: 1,
          source
        }] : []),
        ...(topPost && topPostSummary ? [{
          category: "top_post_engagement",
          content: `Top recent post: ${topPostSummary} (${topPost.accountLabel ?? topPost.platform}).`,
          confidence: 0.8,
          source: { ...source, platform: topPost.platform, account: topPost.accountLabel, post_date: topPost.date }
        }] : []),
        ...(bestTimes.windows[0] ? [{
          category: "best_posting_window",
          content: `Best observed posting window: ${bestTimes.windows[0].label} UTC, based on ${bestTimes.sampleSize} timed posts (${bestTimes.confidence} confidence).`,
          confidence: bestTimes.confidence === "high" ? 0.9 : bestTimes.confidence === "medium" ? 0.7 : 0.4,
          source: { ...source, timezone: "UTC", post_count: bestTimes.sampleSize }
        }] : [])
      ]);
      snapshot.memoryItems = (await readWorkspaceMemory(supabase, member.workspace_id)).map((row) => row.content);
    }

    if (supabase && !selectedAccountId) await writeAnalyticsCache(supabase, cacheAccountId, snapshot);
    return snapshot;
  } catch (error) {
    logger.error("meta_analytics_failed", { reason: error instanceof Error ? error.message : "unknown" });
    return withStoredMemory(emptyAnalytics(error instanceof Error ? error.message : "Unable to load Meta analytics."), savedMemory);
  }
}
