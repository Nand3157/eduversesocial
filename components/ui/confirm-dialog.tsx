"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { motion, useReducedMotion } from "framer-motion";
import { Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export type ConfirmDialogProps = {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
};

const CARD_SPRING = { type: "spring" as const, stiffness: 380, damping: 30, mass: 0.85 };

/**
 * Destructive-action confirmation styled with the same card, typography and
 * buttons as the rest of the dashboard modals, so it reads as part of the app
 * instead of a browser prompt.
 *
 * Radix owns mounting (no forceMount / AnimatePresence), which keeps the
 * dialog from being torn down mid-animation as the parent list re-renders;
 * framer-motion only animates the entrance.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Delete",
  cancelLabel = "Keep it",
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  const reduceMotion = useReducedMotion();
  const cancelRef = React.useRef<HTMLButtonElement>(null);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content
          asChild
          onOpenAutoFocus={(event) => {
            // Focus the safe choice: Enter keeps the conversation.
            event.preventDefault();
            cancelRef.current?.focus();
          }}
        >
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 18, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={CARD_SPRING}
            className="fixed left-1/2 top-1/2 z-50 w-[min(92vw,440px)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-2xl border border-borderSoft bg-card p-6 shadow-glass"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-danger/60 to-transparent"
            />

            <div className="flex items-start gap-4">
              <span
                aria-hidden="true"
                className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-danger/25 bg-danger/10 text-danger"
              >
                <Trash2 className="h-4 w-4" />
              </span>

              <div className="min-w-0 flex-1">
                <Dialog.Title className="font-display text-lg font-semibold leading-snug tracking-tight text-ink">
                  {title}
                </Dialog.Title>
                {description && (
                  <Dialog.Description className="mt-1.5 text-sm leading-6 text-mutedText">
                    {description}
                  </Dialog.Description>
                )}
              </div>
            </div>

            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                ref={cancelRef}
                type="button"
                variant="secondary"
                onClick={onCancel}
                className={cn("w-full sm:w-auto")}
              >
                {cancelLabel}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={onConfirm}
                className="w-full border-danger/30 bg-danger text-white hover:border-danger/40 hover:bg-danger/90 sm:w-auto"
              >
                <Trash2 aria-hidden="true" className="h-4 w-4" />
                {confirmLabel}
              </Button>
            </div>
          </motion.div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
