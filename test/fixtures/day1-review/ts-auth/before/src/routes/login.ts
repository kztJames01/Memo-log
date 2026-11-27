import { refreshSession } from "../auth/session.js";

export function handleTokenRefreshRoute(userId: string, token: string): { token: string } {
  const session = refreshSession(userId, token);
  return { token: session.accessToken };
}
