import { PageHeading } from "@/components/dashboard/page-heading";
import { NotificationList, type NotificationRow } from "@/components/dashboard/notification-list";
import { AccountHealthPanel } from "@/components/dashboard/account-health-panel";
import { checkWorkspaceAccountHealth, type AccountHealthReport } from "@/lib/account-health";
import { createClient } from "@/lib/supabase/server";

/**
 * Notifications read real `public.notifications` rows. Analytics writes a
 * workspace-scoped notification when a saved signal changes; account health
 * monitoring writes one when a Meta token expires, permissions change,
 * publishing fails, or analytics stop syncing. Health is re-checked on each
 * visit so the inbox reflects the current state of the connected accounts.
 */
export default async function NotificationsPage() {
  let notifications: NotificationRow[] = [];
  let error = false;
  let health: AccountHealthReport | null = null;
  try {
    const supabase = await createClient();
    if (!supabase) {
      error = true;
    } else {
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        const { data: member } = await supabase
          .from("workspace_members")
          .select("workspace_id")
          .eq("user_id", user.id)
          .limit(1)
          .maybeSingle();
        if (member) {
          try {
            health = await checkWorkspaceAccountHealth(supabase, member.workspace_id);
          } catch {
            health = null;
          }
        }
      }
      const { data, error: queryError } = await supabase
        .from("notifications")
        .select("id,type,title,body,read_at,created_at")
        .order("created_at", { ascending: false })
        .limit(50);
      if (queryError) {
        error = true;
      } else {
        notifications = (data ?? []) as NotificationRow[];
      }
    }
  } catch {
    error = true;
  }

  return (
    <div className="space-y-6">
      <PageHeading description="Important changes, completed work, and new audience signals." eyebrow="Stay in the loop" title="Notifications" />
      {health && <AccountHealthPanel report={health} />}
      <NotificationList notifications={notifications} error={error} />
    </div>
  );
}
