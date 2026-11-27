import { refreshSession } from "../auth/session.js";
import * as sessionNs from "../auth/session.js";

export function handleTokenRefreshRoute(
  userId: string,
  token: string,
  rotationToken: string,
): { token: string } {
  const session = refreshSession(userId, token, rotationToken);
  return { token: session.accessToken };
}

export const aliasedSessionBuilder = sessionNs.buildSessionPayload;
