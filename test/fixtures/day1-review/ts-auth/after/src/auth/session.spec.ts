import { refreshSession, revokeSession } from "./session.js";

export function verifyRefreshSessionFlow(): boolean {
  const record = refreshSession("u_1", "tok_valid_12345", "rot_99");
  return record.userId === "u_1" && revokeSession("u_1", "logout");
}
