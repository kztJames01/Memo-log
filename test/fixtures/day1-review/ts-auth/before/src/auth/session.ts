import { validateToken, hashRefreshToken } from "./validator.js";

export interface SessionRecord {
  userId: string;
  accessToken: string;
  expiresAt: number;
}

/**
 * Refreshes an active user session token.
 */
export function refreshSession(userId: string, currentToken: string): SessionRecord {
  const isValid = validateToken(currentToken);
  if (!isValid) {
    throw new Error("Invalid session token");
  }
  const digest = hashRefreshToken(currentToken);
  return buildSessionPayload(userId, digest);
}

export function buildSessionPayload(userId: string, tokenDigest: string): SessionRecord {
  return {
    userId,
    accessToken: `tok_${userId}_${tokenDigest}`,
    expiresAt: Date.now() + 3600_000,
  };
}

export function formatSessionAudit(userId: string): string {
  return `session:${userId}`;
}
