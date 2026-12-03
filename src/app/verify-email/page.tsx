import type { Metadata } from "next";
import { VerifyEmailCard } from "./verify-email-card";

export const metadata: Metadata = {
  title: "Confirm your email · Kintwadi",
  robots: { index: false },
  // The link contains a one-time token, so never send it to other sites.
  referrer: "no-referrer",
};

export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await searchParams;
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-4">
      <VerifyEmailCard token={typeof token === "string" ? token : null} />
    </main>
  );
}
