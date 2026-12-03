/**
 * Checks for a production deployment. Pure functions over the environment; run by
 * src/db/vercel-build.ts. Output goes to the build log, so it must never include a secret, an
 * email address or the AWS account id.
 */
import {
  DEFAULT_EMAIL_FROM,
  hasAwsCredentials,
  hasSmtpConfig,
  isResendSandbox,
  resolveEmailProvider,
  type Env,
} from '@/lib/email-provider';

/**
 * Only production deployments migrate. Previews may share the production database, so a branch
 * must never change its schema. Throws when production is missing a database URL.
 */
export function migrationPlan(env: Env): 'run' | 'skip' {
  if (env.VERCEL_ENV !== 'production') return 'skip';
  if (!env.MIGRATION_DATABASE_URL) throw new Error('MIGRATION_DATABASE_URL is not set for Production in Vercel.');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set for Production in Vercel.');
  return 'run';
}

const redactAccountId = (value: string) => value.replace(/\b\d{12}\b/g, '<account-id>');

function emailWarnings(env: Env): string[] {
  const from = env.EMAIL_FROM || DEFAULT_EMAIL_FROM;
  const warnings: string[] = [];
  switch (resolveEmailProvider(env, from)) {
    case 'console':
      return ['No email service is configured: confirmation and password-reset emails will fail.'];
    case 'smtp':
      if (!hasSmtpConfig(env)) warnings.push('EMAIL_PROVIDER=smtp needs SMTP_HOST, SMTP_USER and SMTP_PASS.');
      if (!env.EMAIL_FROM) warnings.push('Set EMAIL_FROM to an address your SMTP server may send from.');
      break;
    case 'ses':
      if (!hasAwsCredentials(env)) warnings.push('EMAIL_PROVIDER=ses needs AWS_REGION and AWS credentials.');
      if (!env.EMAIL_FROM || isResendSandbox(from)) warnings.push('SES needs EMAIL_FROM set to a verified sender.');
      break;
    case 'resend':
      if (!env.RESEND_API_KEY) warnings.push('EMAIL_PROVIDER=resend needs RESEND_API_KEY.');
      if (isResendSandbox(from)) {
        warnings.push('EMAIL_FROM is a resend.dev test sender, which can only email the Resend account owner.');
      }
      break;
  }
  return warnings;
}

/** Non-secret settings for the build log: values Terraform must match, and likely problems. */
export function describeConfig(env: Env): { email: string; terraform: string[]; warnings: string[] } {
  const warnings = emailWarnings(env);
  const model = env.BEDROCK_MODEL_ID?.trim() ?? '';
  const roleName = env.AWS_ROLE_ARN?.split('/').pop()?.trim();

  if (!model) warnings.push('BEDROCK_MODEL_ID is not set: AI features are off.');
  else if (!/^[a-z]+\.anthropic\./.test(model)) {
    warnings.push('BEDROCK_MODEL_ID is not a plain inference-profile id, so infra/iam.tf cannot use it as is.');
  }

  return {
    email: resolveEmailProvider(env, env.EMAIL_FROM || DEFAULT_EMAIL_FROM),
    terraform: [
      `bedrock_model_id = "${model}"`,
      `bedrock_embed_model_id = "${env.BEDROCK_EMBED_MODEL_ID || 'amazon.titan-embed-text-v2:0'}"`,
      `app_role_names = [${roleName ? `"${roleName}"` : ''}]`,
    ].map(redactAccountId),
    warnings,
  };
}
