"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { Loader2, MailCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { requestEmailVerification } from "@/lib/auth/email-verification-actions";
import { AI_LIMIT_CONTACT_EMAIL } from "@/lib/ai/types";

type State = "idle" | "sending" | "sent" | "too_many" | "failed";

/** Sends the confirmation email and shows the result next to the button. */
export function SendVerificationButton() {
  const t = useTranslations("aiLimit");
  const [state, setState] = React.useState<State>("idle");

  const send = async () => {
    setState("sending");
    try {
      const res = await requestEmailVerification();
      setState(res.ok ? "sent" : res.reason);
    } catch {
      setState("failed");
    }
  };

  return (
    <div className="space-y-2">
      <Button onClick={send} disabled={state === "sending" || state === "sent"} className="w-full sm:w-auto">
        {state === "sending" ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        ) : (
          <MailCheck className="h-4 w-4" aria-hidden="true" />
        )}
        {t("sendLink")}
      </Button>
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {state === "sent" && t("sent")}
        {state === "too_many" && t("tooMany", { email: AI_LIMIT_CONTACT_EMAIL })}
        {state === "failed" && t("failed", { email: AI_LIMIT_CONTACT_EMAIL })}
      </p>
    </div>
  );
}
