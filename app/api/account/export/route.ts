import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

const PAGE_SIZE = 500;
const MAX_ROWS_PER_TABLE = 10_000;
const MAX_BYTES_PER_TABLE = 8 * 1024 * 1024;
const MAX_EXPORT_BYTES = 50 * 1024 * 1024;

async function readAllRows<T>(
  loadPage: (from: number, to: number) => Promise<{
    data: T[] | null;
    error: { message: string } | null;
  }>,
  options: { pageSize?: number; maxBytes?: number } = {}
): Promise<T[]> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const maxBytes = options.maxBytes ?? MAX_BYTES_PER_TABLE;
  const rows: T[] = [];
  let payloadBytes = 0;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await loadPage(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    payloadBytes += Buffer.byteLength(JSON.stringify(data ?? []), "utf8");
    if (payloadBytes > maxBytes) throw new Error("EXPORT_TOO_LARGE");
    rows.push(...(data ?? []));
    if (rows.length > MAX_ROWS_PER_TABLE) {
      throw new Error("EXPORT_TOO_LARGE");
    }
    if (!data || data.length < pageSize) return rows;
  }
}

export async function GET() {
  const supabase = await createClient();
  if (!supabase) {
    return NextResponse.json({ message: "Authentication is not configured." }, { status: 503 });
  }

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ message: "Sign in required." }, { status: 401 });

  const rate = await checkRateLimit(`account-export:${user.id}`, 2, 60 * 60 * 1000);
  if (!rate.allowed) {
    return NextResponse.json({ message: "You can download your data twice per hour." }, { status: 429 });
  }

  const { data: membership, error: membershipError } = await supabase
    .from("workspace_members")
    .select("workspace_id")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();
  if (membershipError) {
    return NextResponse.json({ message: "Could not load your workspace." }, { status: 500 });
  }
  if (!membership) return NextResponse.json({ message: "Workspace unavailable." }, { status: 403 });

  const workspaceId = membership.workspace_id;
  try {
    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id,name,slug,created_at")
      .eq("id", workspaceId)
      .maybeSingle();
    if (workspaceError) throw new Error(workspaceError.message);

    const [profile, posts, analytics, recommendations, memory, notifications,
      socialAccounts, scheduledPosts, recurringSlots, conversations] = await Promise.all([
      supabase.from("profiles").select("display_name,avatar_url,created_at,updated_at").eq("id", user.id).maybeSingle(),
      readAllRows(async (from, to) => await supabase.from("posts").select("*").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("analytics").select("*").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("recommendations").select("*").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("memory").select("*").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("notifications").select("*").eq("workspace_id", workspaceId).order("id").range(from, to)),
      // Explicitly omit encrypted access tokens from downloaded data.
      readAllRows(async (from, to) => await supabase.from("social_accounts").select("id,platform,handle,username,display_name,avatar_url,status,scopes,token_expires_at,parent_account_id,created_at,updated_at").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("scheduled_posts").select("id,user_id,account_id,platform,content,media,media_type,scheduled_at,published_at,external_post_id,status,approval_status,idempotency_key,created_at,updated_at").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("recurring_content_slots").select("*").eq("workspace_id", workspaceId).order("id").range(from, to)),
      readAllRows(async (from, to) => await supabase.from("chat_conversations").select("id,created_by,title,created_at,updated_at").eq("workspace_id", workspaceId).order("id").range(from, to))
    ]);

    if (profile.error) throw new Error(profile.error.message);
    const conversationIds = conversations.map((conversation) => conversation.id);
    const chatMessages = [];
    for (let index = 0; index < conversationIds.length; index += 100) {
      const batch = conversationIds.slice(index, index + 100);
      const messages = await readAllRows(async (from, to) => await supabase
        .from("chat_messages")
        .select("id,conversation_id,role,content,image,created_at")
        .in("conversation_id", batch)
        .order("id")
        .range(from, to));
      chatMessages.push(...messages);
      if (chatMessages.length > MAX_ROWS_PER_TABLE) throw new Error("EXPORT_TOO_LARGE");
    }

    const exportedAt = new Date().toISOString();
    const body = JSON.stringify({
      format: "eduverse-workspace-export-v1",
      exportedAt,
      account: { email: user.email ?? null, profile: profile.data },
      workspace,
      note: "This export contains shared workspace content visible to its members. Social account access tokens are excluded.",
      data: {
        socialAccounts,
        posts,
        analytics,
        recommendations,
        memory,
        notifications,
        scheduledPosts,
        recurringSlots,
        conversations,
        chatMessages
      }
    });
    if (Buffer.byteLength(body, "utf8") > MAX_EXPORT_BYTES) {
      return NextResponse.json({ message: "This workspace is too large for a single download. Contact support for an export." }, { status: 413 });
    }

    return new NextResponse(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="eduverse-workspace-${exportedAt.slice(0, 10)}.json"`,
        "Cache-Control": "private, no-store, max-age=0"
      }
    });
  } catch (error) {
    if (error instanceof Error && error.message === "EXPORT_TOO_LARGE") {
      return NextResponse.json({ message: "This workspace is too large for a single download. Contact support for an export." }, { status: 413 });
    }
    return NextResponse.json({ message: "Could not prepare your data download. Please try again." }, { status: 500 });
  }
}
