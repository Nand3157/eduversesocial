"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AnimatePresence, motion, useReducedMotion, type Variants } from "framer-motion";
import { Trash2 } from "lucide-react";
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

  // Children fade in just behind the card, so the dialog settles instead of
  // arriving all at once.
  const stagger: Variants = {
    hidden: {},
    show: { transition: { staggerChildren: reduceMotion ? 0 : 0.055, delayChildren: reduceMotion ? 0 : 0.08 } }
  };
  const rise: Variants = {
    hidden: { opacity: 0, y: reduceMotion ? 0 : 8 },
    show: { opacity: 1, y: 0, transition: { duration: 0.28, ease: "easeOut" } }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div
                className="fixed inset-0 z-50 bg-background/70 backdrop-blur-md"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2 }}
              />
            </Dialog.Overlay>
            <Dialog.Content
              asChild
              forceMount
              role="alertdialog"
              onOpenAutoFocus={(event) => {
                // Focus the safe choice: Enter keeps the conversation.
                event.preventDefault();
                cancelRef.current?.focus();
              }}
            >
              <motion.div
                className="fixed inset-0 z-50 m-auto h-fit w-[min(92vw,440px)] overflow-hidden rounded-[26px] border border-borderSoft bg-card p-5 shadow-glass sm:p-6"
                initial={{
                  opacity: 0,
                  y: reduceMotion ? 0 : 22,
                  scale: reduceMotion ? 1 : 0.93,
                  filter: reduceMotion ? "blur(0px)" : "blur(8px)"
                }}
                animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
                exit={{
                  opacity: 0,
                  y: reduceMotion ? 0 : 12,
                  scale: reduceMotion ? 1 : 0.97,
                  filter: reduceMotion ? "blur(0px)" : "blur(4px)",
                  transition: { duration: 0.16, ease: "easeIn" }
                }}
                transition={CARD_SPRING}
              >
                <motion.span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-danger/70 to-transparent"
                  initial={{ opacity: 0, scaleX: 0.4 }}
                  animate={{ opacity: 1, scaleX: 1 }}
                  transition={{ delay: 0.16, duration: 0.4, ease: "easeOut" }}
                />

                <motion.div variants={stagger} initial="hidden" animate="show" className="flex items-start gap-4">
                  <motion.div
                    aria-hidden="true"
                    className="relative grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-danger/10 text-danger ring-1 ring-inset ring-danger/25"
                    initial={{ opacity: 0, scale: reduceMotion ? 1 : 0.6, rotate: reduceMotion ? 0 : -8 }}
                    animate={{ opacity: 1, scale: 1, rotate: 0 }}
                    transition={{ ...CARD_SPRING, delay: 0.06 }}
                  >
                    {!reduceMotion && (
                      <>
                        <motion.span
                          className="absolute inset-0 rounded-2xl border border-danger/40"
                          animate={{ scale: [1, 1.45], opacity: [0.5, 0] }}
                          transition={{ duration: 1.9, repeat: Infinity, ease: "easeOut" }}
                        />
                        <motion.span
                          className="absolute inset-0 rounded-2xl border border-danger/30"
                          animate={{ scale: [1, 1.45], opacity: [0.35, 0] }}
                          transition={{ duration: 1.9, repeat: Infinity, ease: "easeOut", delay: 0.65 }}
                        />
                      </>
                    )}
                    <motion.span
                      className="relative"
                      animate={reduceMotion ? undefined : { rotate: [0, -10, 0] }}
                      transition={{ delay: 0.32, duration: 0.5, ease: "easeInOut" }}
                    >
                      <Trash2 className="h-5 w-5" />
                    </motion.span>
                  </motion.div>

                  <div className="min-w-0 flex-1">
                    <Dialog.Title asChild>
                      <motion.h2 variants={rise} className="font-display text-lg font-semibold leading-snug tracking-tight text-ink">
                        {title}
                      </motion.h2>
                    </Dialog.Title>
                    {description && (
                      <Dialog.Description asChild>
                        <motion.p variants={rise} className="mt-1.5 text-sm leading-6 text-mutedText">
                          {description}
                        </motion.p>
                      </Dialog.Description>
                    )}
                  </div>
                </motion.div>

                <motion.div
                  variants={stagger}
                  initial="hidden"
                  animate="show"
                  className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
                >
                  <motion.div variants={rise}>
                    <Button
                      ref={cancelRef}
                      type="button"
                      variant="secondary"
                      onClick={onCancel}
                      className="w-full sm:w-auto"
                    >
                      {cancelLabel}
                    </Button>
                  </motion.div>
                  <motion.div variants={rise}>
                    <Button
                      type="button"
                      onClick={onConfirm}
                      className="w-full border border-danger/30 bg-danger text-white shadow-sm hover:bg-danger/90 sm:w-auto"
                    >
                      <Trash2 aria-hidden="true" className="h-4 w-4" />
                      {confirmLabel}
                    </Button>
                  </motion.div>
                </motion.div>
              </motion.div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
}
