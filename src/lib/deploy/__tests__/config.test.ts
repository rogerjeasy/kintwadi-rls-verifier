/** Production deploy checks: when migrations run, and which config problems the build log reports. */
import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { describeConfig, migrationPlan } from '../config';

const DB = { DATABASE_URL: 'postgres://app', MIGRATION_DATABASE_URL: 'postgres://owner' };

describe('migrationPlan', () => {
  it('runs for production deployments', () => {
    expect(migrationPlan({ VERCEL_ENV: 'production', ...DB })).toBe('run');
  });
  it.each(['preview', 'development', undefined])('never touches the database for %s builds', (VERCEL_ENV) => {
    expect(migrationPlan({ VERCEL_ENV, ...DB })).toBe('skip');
  });
  it('stops a production deployment when a database URL is missing', () => {
    expect(() => migrationPlan({ VERCEL_ENV: 'production', DATABASE_URL: 'x' })).toThrow(/MIGRATION_DATABASE_URL/);
    expect(() => migrationPlan({ VERCEL_ENV: 'production', MIGRATION_DATABASE_URL: 'x' })).toThrow(/DATABASE_URL/);
  });
});

describe('describeConfig', () => {
  const ACCOUNT_ID = '1'.repeat(12); // a made-up AWS account id
  const ROLE = {
    AWS_REGION: 'us-east-1',
    AWS_ROLE_ARN: `arn:aws:iam::${ACCOUNT_ID}:role/team/kintwadi-vercel`,
    BEDROCK_MODEL_ID: 'us.anthropic.claude-test-v1:0',
  };

  it('prints the Terraform values to copy, without the AWS account id', () => {
    const { terraform } = describeConfig({ ...ROLE });
    expect(terraform).toEqual([
      'bedrock_model_id = "us.anthropic.claude-test-v1:0"',
      'bedrock_embed_model_id = "amazon.titan-embed-text-v2:0"',
      'app_role_names = ["kintwadi-vercel"]',
    ]);
    expect(terraform.join()).not.toContain(ACCOUNT_ID);
  });
  it('redacts the account id when the model is configured as an ARN', () => {
    const { terraform, warnings } = describeConfig({
      ...ROLE,
      BEDROCK_MODEL_ID: `arn:aws:bedrock:us-east-1:${ACCOUNT_ID}:inference-profile/us.anthropic.x`,
    });
    expect([...terraform, ...warnings].join()).not.toContain(ACCOUNT_ID);
    expect(warnings.join()).toMatch(/BEDROCK_MODEL_ID/);
  });
  it('warns when no real email service is configured', () => {
    expect(describeConfig({}).warnings.join()).toMatch(/email/i);
    expect(describeConfig({ EMAIL_PROVIDER: 'console' }).warnings.join()).toMatch(/email/i);
  });
  it('warns when the chosen email service is missing its settings', () => {
    expect(describeConfig({ EMAIL_PROVIDER: 'smtp' }).warnings.join()).toMatch(/SMTP_/);
    expect(describeConfig({ EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'a@x.com' }).warnings.join()).toMatch(/RESEND_API_KEY/);
    expect(describeConfig({ EMAIL_PROVIDER: 'ses' }).warnings.join()).toMatch(/EMAIL_FROM/);
  });
  it('warns about the Resend test sender, which cannot email other people', () => {
    expect(describeConfig({ RESEND_API_KEY: 'k', EMAIL_FROM: 'K <onboarding@resend.dev>' }).warnings.join()).toMatch(/resend\.dev/);
  });
  it('never prints secret values', () => {
    // Generated per run, so no credential-looking string lives in the source.
    const smtpPass = randomUUID();
    const awsKey = randomUUID();
    const out = JSON.stringify(
      describeConfig({ ...ROLE, SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: smtpPass, AWS_SECRET_ACCESS_KEY: awsKey, EMAIL_FROM: 'a@x.com' }),
    );
    expect(out).not.toContain(smtpPass);
    expect(out).not.toContain(awsKey);
  });
});
