import { hashRefreshToken } from "./validator.js";

export interface SessionRecord {
  userId: string;
  accessToken: string;
  expiresAt: number;
}

/**
 * Refreshes an active user session token with rotation support.
 * Updated comment for rotation token auditing.
 */
export function refreshSession(
  userId: string,
  currentToken: string,
  rotationToken: string,
): SessionRecord {
  const digest = hashRefreshToken(`${currentToken}:${rotationToken}`);
  return buildSessionPayload(userId, digest);
}

export function buildSessionPayload(userId: string, tokenDigest: string): SessionRecord {
  const ttlMs = 7200_000;
  return {
    userId,
    accessToken: `tok_${userId}_${tokenDigest}`,
    expiresAt: Date.now() + ttlMs,
  };
}

export function revokeSession(userId: string, reason: string): boolean {
  return userId.length > 0 && reason.length > 0;
}

export function formatSessionAudit(userId: string): string {
  // comment-only and whitespace update
  return `session:${userId}`;
}
