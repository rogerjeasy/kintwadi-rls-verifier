/**
 * Transactional email + urgent escalation alerts — the AWS-native notification layer.
 *
 * Email goes through whichever provider `resolveProvider()` selects:
 *   - `ses`     — Amazon SES (the architecture's choice; @aws-sdk/client-sesv2).
 *   - `smtp`    — any SMTP server via nodemailer. Set it to Gmail to email ANYONE for free with
 *                 no domain + no production approval (just a Google App Password). See .env.example.
 *   - `resend`  — Resend (kept as an alternative / fast local setup).
 *   - `console` — logs the message to the server console so flows work end-to-end with zero setup.
 * Set `EMAIL_PROVIDER` to force one; otherwise we auto-pick: SMTP when SMTP creds are present, else
 * SES when AWS creds + a real (non resend.dev) `EMAIL_FROM` are present, else Resend when its key is
 * set, else console. Callers (password reset, invitations) never change regardless of provider.
 *
 * Escalations (a logged fall, an ER visit) fan out through Amazon SNS — see `sendEscalation()`.
 */
import 'server-only';
import {
  passwordResetEmail,
  emailVerificationEmail,
  invitationEmail,
  welcomeEmail,
  joinedCircleEmail,
  dailyDigestEmail,
  incidentEscalationEmail,
  serviceStatusAlertEmail,
  contactMessageEmail,
  notificationEmail,
} from '@/lib/email-templates';
import { serverLog, maskEmail } from '@/lib/log';
import { classifyEmailDeliverability, type UndeliverableReason } from '@/lib/email-address';
import {
  DEFAULT_EMAIL_FROM,
  hasAwsCredentials,
  hasSmtpConfig,
  resolveEmailProvider,
  type EmailProvider,
} from './email-provider';
import type { Digest } from '@/components/digest/types';

const FROM = process.env.EMAIL_FROM || DEFAULT_EMAIL_FROM;

type Email = { to: string; subject: string; html: string; text: string };

/**
 * Outcome of a send. `delivered: false` is NOT an error — it means we deliberately skipped a send to
 * an address that can't receive mail (a `.demo` seed address or a syntactically invalid one). The
 * notification dispatcher uses `reason` to record an in-app notice instead. A genuine provider
 * failure still throws (callers decide whether that's fatal).
 */
export type DeliveryResult =
  | { delivered: true; provider: EmailProvider }
  | { delivered: false; reason: UndeliverableReason };

let _ses: import('@aws-sdk/client-sesv2').SESv2Client | null = null;
async function sesClient() {
  if (!_ses) {
    const { SESv2Client } = await import('@aws-sdk/client-sesv2');
    const { awsCredentials } = await import('@/lib/aws/credentials');
    _ses = new SESv2Client({ region: process.env.AWS_REGION, credentials: await awsCredentials() });
  }
  return _ses;
}

async function deliverViaSes(email: Email): Promise<void> {
  const { SendEmailCommand } = await import('@aws-sdk/client-sesv2');
  const client = await sesClient();
  await client.send(
    new SendEmailCommand({
      FromEmailAddress: FROM,
      Destination: { ToAddresses: [email.to] },
      Content: {
        Simple: {
          Subject: { Data: email.subject, Charset: 'UTF-8' },
          Body: {
            Html: { Data: email.html, Charset: 'UTF-8' },
            Text: { Data: email.text, Charset: 'UTF-8' },
          },
        },
      },
    }),
  );
}

let _smtp: import('nodemailer').Transporter | null = null;
async function smtpTransport() {
  if (!_smtp) {
    const mod = await import('nodemailer');
    const nodemailer = mod.default ?? mod;
    const port = Number(process.env.SMTP_PORT ?? 465);
    _smtp = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      // 465 = implicit TLS; 587/others = STARTTLS upgrade.
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return _smtp;
}

async function deliverViaSmtp(email: Email): Promise<void> {
  if (!hasSmtpConfig(process.env)) {
    throw new Error('SMTP selected but SMTP_HOST / SMTP_USER / SMTP_PASS are not all set');
  }
  const transport = await smtpTransport();
  await transport.sendMail({
    from: FROM,
    to: email.to,
    subject: email.subject,
    html: email.html,
    text: email.text,
  });
}

async function deliverViaResend(email: Email): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('Resend selected but RESEND_API_KEY is not set');
  // Imported lazily so the module loads even if `resend` isn't installed yet.
  const { Resend } = await import('resend');
  const resend = new Resend(apiKey);
  const { error } = await resend.emails.send({
    from: FROM,
    to: email.to,
    subject: email.subject,
    html: email.html,
    text: email.text,
  });
  if (error) throw new Error(`Resend error: ${error.message}`);
}

async function deliver(email: Email): Promise<DeliveryResult> {
  // Deliverability gate (FIRST, before any provider work): never attempt a send to a demo/placeholder
  // or syntactically invalid address. Seed data is full of `@…​.demo` mailboxes that don't exist, so a
  // real send would only bounce. We skip it and report the reason back so the caller can surface an
  // in-app notice instead of silently dropping the message. Logged as 'skipped' (info), not a failure.
  const verdict = classifyEmailDeliverability(email.to);
  if (!verdict.deliverable) {
    // Logging hygiene: mask the address + log the reason only — NEVER the subject (it can carry a
    // recipient's name, e.g. the invitation / digest templates).
    serverLog('email', 'deliver', 'skipped', { to: maskEmail(email.to), reason: verdict.reason });
    return { delivered: false, reason: verdict.reason };
  }

  const provider = resolveEmailProvider(process.env, FROM);
  try {
    if (provider === 'ses') await deliverViaSes(email);
    else if (provider === 'smtp') await deliverViaSmtp(email);
    else if (provider === 'resend') await deliverViaResend(email);
    else if (process.env.NODE_ENV === 'production') {
      // Never report success without sending, and never log the body: it can hold a private link.
      throw new Error('No email service is configured');
    } else {
      // console fallback: surface enough to continue the flow by hand in local dev.
      console.warn(
        `\n[email] no provider configured (EMAIL_PROVIDER=console) — not actually sending.\n` +
          `  to:      ${email.to}\n  subject: ${email.subject}\n  text:\n${email.text}\n`,
      );
    }
    // Recipient is masked to its domain — never log the full address (PII).
    serverLog('email', 'deliver', 'success', { provider, to: maskEmail(email.to) });
    return { delivered: true, provider };
  } catch (err) {
    serverLog('email', 'deliver', 'failure', {
      provider,
      to: maskEmail(email.to),
      reason: (err as Error)?.name ?? 'error',
    });
    throw err; // callers decide whether a send failure is fatal (it usually isn't).
  }
}

/** Send the "reset your password" email containing the one-time link. */
export async function sendPasswordResetEmail(to: string, resetUrl: string): Promise<DeliveryResult> {
  const { subject, html, text } = passwordResetEmail({ resetUrl });
  return deliver({ to, subject, html, text });
}

/** Send the "confirm your email" link. */
export async function sendEmailVerificationEmail(to: string, verifyUrl: string): Promise<DeliveryResult> {
  const { subject, html, text } = emailVerificationEmail({ verifyUrl });
  return deliver({ to, subject, html, text });
}

/** Send a generic per-member activity notification email (the "Email" notification channel). */
export async function sendNotificationEmail(params: {
  to: string;
  title: string;
  body: string;
  url: string;
  ctaLabel?: string;
}): Promise<DeliveryResult> {
  const { to, ...rest } = params;
  const { subject, html, text } = notificationEmail(rest);
  return deliver({ to, subject, html, text });
}

/** Invite a new member into a care circle. `inviteUrl` is the /invite/<token> capability link. */
export async function sendInvitationEmail(params: {
  to: string;
  inviteUrl: string;
  inviterName: string;
  recipientName: string;
  role: string;
  personalNote?: string;
}): Promise<DeliveryResult> {
  const { to, ...rest } = params;
  const { subject, html, text } = invitationEmail(rest);
  return deliver({ to, subject, html, text });
}

/** Welcome the circle owner once onboarding completes. Optional — call after a successful setup. */
export async function sendWelcomeEmail(params: {
  to: string;
  recipientName: string;
  dashboardUrl: string;
}): Promise<DeliveryResult> {
  const { to, recipientName, dashboardUrl } = params;
  const { subject, html, text } = welcomeEmail({ recipientName, dashboardUrl });
  return deliver({ to, subject, html, text });
}

/** Welcome a new member the first time they accept an invitation and join a circle. */
export async function sendJoinedCircleEmail(params: {
  to: string;
  recipientName: string;
  circleName: string;
  role: string;
  dashboardUrl: string;
}): Promise<DeliveryResult> {
  const { to, ...rest } = params;
  const { subject, html, text } = joinedCircleEmail(rest);
  return deliver({ to, subject, html, text });
}

/**
 * Email one member their nightly Daily Digest. Best-effort: the caller (cron) decides whether a
 * single failed send should stop the run — it shouldn't, so this throws and the caller catches per
 * recipient. `deliver()` already logs success/failure with a masked address.
 */
export async function sendDigestEmail(params: {
  to: string;
  digest: Digest;
  recipientName: string;
  dayLabel: string;
  digestUrl: string;
}): Promise<DeliveryResult> {
  const { to, ...rest } = params;
  const { subject, html, text } = dailyDigestEmail(rest);
  return deliver({ to, subject, html, text });
}

/**
 * Email one member the urgent "incident reported" alert. Best-effort at the call site: a single
 * failed send must not block the others (the caller fans out with Promise.allSettled). `deliver()`
 * logs success/failure with a masked address.
 */
export async function sendIncidentEscalationEmail(params: {
  to: string;
  recipientName: string;
  reporterName: string;
  typeLabel: string;
  severityLabel: string;
  occurredAtLabel: string;
  description: string;
  incidentUrl: string;
}): Promise<DeliveryResult> {
  const { to, ...rest } = params;
  const { subject, html, text } = incidentEscalationEmail(rest);
  return deliver({ to, subject, html, text });
}

// ============================================================================
// Urgent escalation alerts — Amazon SNS (the diagram's "push & urgent escalation")
// ============================================================================

let _sns: import('@aws-sdk/client-sns').SNSClient | null = null;
async function snsClient() {
  if (!_sns) {
    const { SNSClient } = await import('@aws-sdk/client-sns');
    const { awsCredentials } = await import('@/lib/aws/credentials');
    _sns = new SNSClient({ region: process.env.AWS_REGION, credentials: await awsCredentials() });
  }
  return _sns;
}

/**
 * Normalize a stored phone to E.164 (`+` then 8–15 digits) for SNS, or null if it can't be. We keep
 * a leading `+`; otherwise a raw national number is rejected (we won't guess a country code).
 */
function normalizeE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const plus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^\d]/g, '');
  if (!plus || digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/**
 * Send a direct SMS to ONE phone number via Amazon SNS (`Publish` with `PhoneNumber`). Best-effort
 * and NEVER throws — an SMS hiccup must not roll back the incident that triggered it. Returns true
 * only on a successful publish; logs to the console (and returns false) when SNS/AWS isn't
 * configured or the number isn't valid E.164. `serverLog` records the outcome, never the number.
 */
export async function sendSms(params: { phone: string; message: string }): Promise<boolean> {
  const phone = normalizeE164(params.phone);
  if (!phone) {
    serverLog('escalation', 'sms', 'failure', { reason: 'bad_number' });
    return false;
  }
  if (!hasAwsCredentials(process.env)) {
    console.warn(`\n[escalation] SNS SMS not configured — not actually texting.\n  message: ${params.message}\n`);
    serverLog('escalation', 'sms', 'failure', { reason: 'not_configured' });
    return false;
  }
  try {
    const { PublishCommand } = await import('@aws-sdk/client-sns');
    const client = await snsClient();
    await client.send(
      new PublishCommand({
        PhoneNumber: phone,
        // SNS splits long bodies into multiple segments; keep it tight to stay cheap + readable.
        Message: params.message.replace(/\s+/g, ' ').trim().slice(0, 600),
        // Transactional = higher delivery priority than Promotional (right for urgent care alerts).
        MessageAttributes: {
          'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' },
        },
      }),
    );
    serverLog('escalation', 'sms', 'success', {});
    return true;
  } catch (err) {
    serverLog('escalation', 'sms', 'failure', { reason: (err as Error)?.name ?? 'error' });
    return false;
  }
}

/**
 * Fan out an urgent alert (a logged fall, ER visit, missed critical med…) to the escalation
 * topic so every subscribed coordinator is notified at once. Best-effort and NEVER throws — an
 * alerting hiccup must not roll back the incident write that triggered it. Falls back to the
 * console when `SNS_ESCALATIONS_TOPIC_ARN` isn't configured, so the flow still works in dev.
 *
 * `attributes` become SNS message attributes (e.g. `{ circleId, severity }`) for topic filtering.
 * Returns true if SNS accepted the publish, false otherwise.
 */
export async function sendEscalation(params: {
  subject: string;
  message: string;
  attributes?: Record<string, string>;
}): Promise<boolean> {
  const topicArn = process.env.SNS_ESCALATIONS_TOPIC_ARN;
  const { subject, message, attributes } = params;

  if (!topicArn || !hasAwsCredentials(process.env)) {
    console.warn(
      `\n[escalation] SNS not configured — not actually sending.\n` +
        `  subject: ${subject}\n  message: ${message}\n`,
    );
    serverLog('escalation', 'publish', 'failure', { reason: 'not_configured' });
    return false;
  }

  try {
    const { PublishCommand } = await import('@aws-sdk/client-sns');
    const client = await snsClient();
    await client.send(
      new PublishCommand({
        TopicArn: topicArn,
        // SNS truncates Subject at 100 chars and disallows newlines — keep it terse.
        Subject: subject.replace(/\s+/g, ' ').slice(0, 100),
        Message: message,
        MessageAttributes: attributes
          ? Object.fromEntries(
              Object.entries(attributes).map(([k, v]) => [k, { DataType: 'String', StringValue: v }]),
            )
          : undefined,
      }),
    );
    serverLog('escalation', 'publish', 'success', attributes);
    return true;
  } catch (err) {
    serverLog('escalation', 'publish', 'failure', { reason: (err as Error)?.name ?? 'error' });
    return false;
  }
}

/**
 * Email one ops recipient a platform service-status alert (outage or recovery). Best-effort at
 * the call site: the status checker fans out with Promise.allSettled so one bad address never
 * blocks the rest. `deliver()` logs success/failure with a masked address.
 */
export async function sendServiceStatusEmail(params: {
  to: string;
  kind: 'down' | 'recovered';
  changed: { name: string; metric: string }[];
  stillDown: { name: string; metric: string }[];
  statusUrl: string;
  checkedAtLabel: string;
}): Promise<DeliveryResult> {
  const { to, ...rest } = params;
  const { subject, html, text } = serviceStatusAlertEmail(rest);
  return deliver({ to, subject, html, text });
}

/**
 * Where contact-form submissions land. `CONTACT_INBOX_EMAIL` wins; otherwise we fall back to the
 * bare address inside `EMAIL_FROM` (e.g. `Kintwadi <team@x>` -> `team@x`) so the flow works with
 * zero extra setup. Returns null only when neither yields an address.
 */
function contactInbox(): string | null {
  const explicit = process.env.CONTACT_INBOX_EMAIL?.trim();
  if (explicit) return explicit;
  const match = FROM.match(/<([^>]+)>/);
  const fallback = (match ? match[1] : FROM).trim();
  return fallback.includes('@') ? fallback : null;
}

/** Email a contact-form submission to the team inbox. Throws when no inbox is configured. */
export async function sendContactMessage(params: {
  name: string;
  email: string;
  topicLabel: string;
  message: string;
}): Promise<DeliveryResult> {
  const to = contactInbox();
  if (!to) throw new Error('contact_inbox_not_configured');
  const { subject, html, text } = contactMessageEmail(params);
  return deliver({ to, subject, html, text });
}
