"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { SendVerificationButton } from "@/components/ai/send-verification-button";
import { confirmEmail } from "@/lib/auth/email-verification-actions";

type State = "idle" | "pending" | "done" | "sign_in" | "invalid" | "failed";

/**
 * With a token: confirm on click, never on page load, so email link scanners can't use it up.
 * Without one: offer to send the link.
 */
export function VerifyEmailCard({ token }: { token: string | null }) {
  const t = useTranslations("aiLimit");
  const [state, setState] = React.useState<State>("idle");

  const confirm = async () => {
    if (!token) return;
    setState("pending");
    const fd = new FormData();
    fd.set("token", token);
    try {
      const res = await confirmEmail(fd);
      setState(res.ok ? "done" : res.reason);
    } catch {
      setState("failed");
    }
  };

  const needsNewLink = !token || state === "invalid";
  const returnPath = token ? `/verify-email?token=${encodeURIComponent(token)}` : "/verify-email";

  return (
    <section className="w-full max-w-md space-y-5 rounded-2xl border bg-card p-6 text-card-foreground shadow-sm sm:p-8">
      <BrandLogo />
      <div className="space-y-2">
        <h1 className="font-display text-2xl font-bold">{t("verify.title")}</h1>
        <p role="status" className="text-muted-foreground">
          {state === "done"
            ? t("verify.done")
            : state === "sign_in"
              ? t("verify.signIn")
              : state === "invalid"
                ? t("verify.invalid")
                : state === "failed"
                  ? t("verify.failed")
                  : token
                    ? t("verify.confirmBody")
                    : t("verify.requestBody")}
        </p>
      </div>

      {state === "done" ? (
        <Button asChild>
          <Link href="/sign-in?session=expired">{t("verify.signInCta")}</Link>
        </Button>
      ) : state === "sign_in" ? (
        <Button asChild>
          <Link href={`/sign-in?callbackUrl=${encodeURIComponent(returnPath)}`}>{t("verify.signInCta")}</Link>
        </Button>
      ) : needsNewLink ? (
        <SendVerificationButton />
      ) : (
        <Button onClick={confirm} disabled={state === "pending"}>
          {state === "pending" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {t("verify.confirm")}
        </Button>
      )}
    </section>
  );
}
