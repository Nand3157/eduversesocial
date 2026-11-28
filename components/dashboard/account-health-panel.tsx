"use client";

import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { AlertTriangle, CheckCircle2, ShieldAlert, TrendingDown, XCircle, type LucideIcon } from "lucide-react";
import type { AccountHealthIssue, AccountHealthKind, AccountHealthReport } from "@/lib/account-health";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { staggerContainer, staggerItemFast } from "@/components/motion-variants";

const KIND_ICON: Record<AccountHealthKind, LucideIcon> = {
  token_expired: XCircle,
  token_expiring: AlertTriangle,
  permission_changed: ShieldAlert,
  publishing_failed: XCircle,
  analytics_stalled: TrendingDown
};

const KIND_LABEL: Record<AccountHealthKind, string> = {
  token_expired: "Token expired",
  token_expiring: "Token expiring",
  permission_changed: "Permissions changed",
  publishing_failed: "Publishing failed",
  analytics_stalled: "Analytics not syncing"
};

/** Reconnect fixes open the shared Meta connect modal instead of a page hop. */
function IssueAction({ issue }: { issue: AccountHealthIssue }) {
  const className = "inline-flex min-h-[40px] shrink-0 items-center rounded-full border border-borderSoft bg-card px-3.5 text-xs font-medium text-ink transition hover:border-primary/40 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none";
  if (issue.needsReconnect) {
    return (
      <button
        className={className}
        onClick={() => window.dispatchEvent(new Event("eduverse:open-meta-connect"))}
        type="button"
      >
        {issue.actionLabel}
      </button>
    );
  }
  return (
    <Link className={className} href={issue.actionHref}>
      {issue.actionLabel}
    </Link>
  );
}

/**
 * Workspace account health, derived from stored Meta facts by
 * `checkWorkspaceAccountHealth`. Shows the live issues plus every alert the
 * monitor wrote to the notification inbox.
 */
export function AccountHealthPanel({ report }: { report: AccountHealthReport }) {
  // Entrance motion is transform/opacity only and skipped entirely when the
  // visitor asks for reduced motion, so the panel stays cheap and comfortable.
  const reduceMotion = useReducedMotion();
  if (report.accountsChecked === 0 && report.issues.length === 0) return null;
  const critical = report.issues.filter((issue) => issue.severity === "critical").length;
  const checkedLabel = new Date(report.checkedAt).toISOString().slice(0, 16).replace("T", " ");

  return (
    <Card className={report.issues.length ? "border-danger/30" : "border-success/30"}>
      {/* Header-only card when healthy: CardHeader ships pb-0 so a following
          CardContent can sit flush, which left this state cramped against the
          bottom border. Restore symmetric padding when there is no body. */}
      <CardHeader className={report.issues.length ? undefined : "pb-6"}>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {report.issues.length ? (
            <AlertTriangle aria-hidden="true" className={critical ? "h-5 w-5 text-danger" : "h-5 w-5 text-[var(--warn)]"} />
          ) : (
            <CheckCircle2 aria-hidden="true" className="h-5 w-5 text-success" />
          )}
          Account health
          {/* Own line on phones (a wrapped `ml-auto` pill floated right with a
              dead gap); right-aligned beside the title once there is room. */}
          <span className="mono basis-full text-[10px] tracking-[0.12em] text-faintText sm:ml-auto sm:basis-auto">
            {report.issues.length ? `${report.issues.length} OPEN${critical ? ` · ${critical} CRITICAL` : ""}` : "ALL HEALTHY"}
          </span>
        </CardTitle>
        <CardDescription>
          {report.issues.length
            ? "Meta tokens, permissions, publishing, and analytics sync are monitored per connected account."
            : "All connected Meta accounts are syncing, permitted, and publishing normally."}
          <span className="mt-1 block text-xs text-faintText">
            Checked {checkedLabel} UTC · {report.accountsChecked} account{report.accountsChecked === 1 ? "" : "s"}
          </span>
        </CardDescription>
      </CardHeader>
      {report.issues.length > 0 && (
        <CardContent>
          <motion.div
            animate="show"
            className="space-y-3"
            initial={reduceMotion ? false : "hidden"}
            variants={staggerContainer}
          >
          {report.issues.map((issue) => {
            const Icon = KIND_ICON[issue.kind];
            return (
              <motion.div
                className={`flex flex-col gap-3 rounded-xl border p-4 sm:flex-row sm:items-start sm:justify-between ${issue.severity === "critical" ? "border-danger/30 bg-danger/10" : "border-[var(--warn)] bg-[var(--warn-soft)]"}`}
                key={issue.id}
                variants={staggerItemFast}
              >
                <div className="flex min-w-0 gap-3">
                  <Icon
                    aria-hidden="true"
                    className={`mt-0.5 h-4 w-4 shrink-0 ${issue.severity === "critical" ? "text-danger" : "text-warning-ink"}`}
                  />
                  <div className="min-w-0">
                    <p className="mono text-[10px] tracking-[0.12em] text-faintText">
                      {issue.severity.toUpperCase()} · {KIND_LABEL[issue.kind].toUpperCase()} · {issue.platform.toUpperCase()}
                    </p>
                    <p className="mt-1 font-medium text-ink">{issue.title}</p>
                    <p className="mt-1 text-sm leading-6 text-mutedText">{issue.body}</p>
                  </div>
                </div>
                <IssueAction issue={issue} />
              </motion.div>
            );
          })}
          </motion.div>
        </CardContent>
      )}
    </Card>
  );
}
