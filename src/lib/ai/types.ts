/** Shared by server actions and the client dialog, so no 'server-only' here. */

/** The app's public support address, used when NEXT_PUBLIC_SUPPORT_EMAIL isn't set. */
const DEFAULT_SUPPORT_EMAIL = 'support@kintwadi.app';

/** Shown when a limit is reached, so people can ask for their account to be unlocked. */
export const AI_LIMIT_CONTACT_EMAIL = process.env.NEXT_PUBLIC_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL;

export type AiBlockReason = 'account_limit' | 'demo_limit' | 'app_limit' | 'verify_email';

/** Why an AI request was refused before any Bedrock call was made. */
export interface AiBlock {
  reason: AiBlockReason;
  /** Daily requests allowed per account (or per network, for the demo). */
  limit: number;
  /** ISO time when the daily counters reset. */
  resetsAt: string;
}

/** Plain-text fallback for callers that don't show the dialog. */
export const AI_BLOCKED_ERROR = 'AI requests aren’t available for this account right now.';
