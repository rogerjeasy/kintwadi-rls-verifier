"use client";

import { useLocale, useTranslations } from "next-intl";
import { Mail } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { AI_LIMIT_CONTACT_EMAIL, type AiBlock } from "@/lib/ai/types";
import { SendVerificationButton } from "./send-verification-button";

export interface AiLimitDialogProps {
  /** Why the AI request was refused, or null to keep the dialog closed. */
  block: AiBlock | null;
  onClose: () => void;
}

/** Explains why an AI request was refused, when it resets, and who to contact. Display only. */
export function AiLimitDialog({ block, onClose }: AiLimitDialogProps) {
  const t = useTranslations("aiLimit");
  const locale = useLocale();

  return (
    <AlertDialog open={block !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        {block && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(`${block.reason}.title`)}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(`${block.reason}.body`, {
                  limit: block.limit,
                  // The server sends UTC; show it in the visitor's own time zone.
                  time: new Date(block.resetsAt).toLocaleString(locale, {
                    weekday: "long",
                    hour: "numeric",
                    minute: "2-digit",
                  }),
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>

            {block.reason === "verify_email" ? (
              <SendVerificationButton />
            ) : (
              <p className="rounded-xl border bg-muted/40 p-3 text-sm">
                {t.rich(block.reason === "account_limit" ? "contactUnlock" : "contactQuestion", {
                  email: () => (
                    <a
                      href={`mailto:${AI_LIMIT_CONTACT_EMAIL}`}
                      className="inline-block max-w-full break-words font-medium text-primary underline underline-offset-4"
                    >
                      <bdi dir="ltr">{AI_LIMIT_CONTACT_EMAIL}</bdi>
                    </a>
                  ),
                })}
              </p>
            )}

            <AlertDialogFooter>
              <AlertDialogCancel>{t("close")}</AlertDialogCancel>
              {block.reason === "account_limit" && (
                <Button asChild>
                  <a
                    href={`mailto:${AI_LIMIT_CONTACT_EMAIL}?subject=${encodeURIComponent(t("mailSubject"))}`}
                  >
                    <Mail className="h-4 w-4" aria-hidden="true" />
                    {t("emailCta")}
                  </a>
                </Button>
              )}
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
