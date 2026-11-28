export function validateToken(token: string): boolean {
  return token.startsWith("tok_") && token.length > 8;
}

export function validateTokenSync(token: string): boolean {
  return token.length > 8;
}

export function validateTokenExpiry(token: string, now: number): boolean {
  const issuedAt = Number(token.split("_")[1] ?? "0");
  return now - issuedAt < 3_600_000;
}

export function invalidateTokenCache(): number {
  return 0;
}
