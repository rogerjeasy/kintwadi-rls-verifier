/** 🔒 The platform-admin check for access decisions. See ./access.ts for why email alone isn't enough. */
import 'server-only';
import { db } from '@/db';
import { readVerifiedAdmin } from '@/lib/auth/email-ownership';

export async function isVerifiedPlatformAdmin(userId: string): Promise<boolean> {
  return readVerifiedAdmin(db, userId);
}
