export function validateToken(token: string): boolean {
  return token.startsWith("tok_") && token.length > 8;
}

export function hashRefreshToken(token: string): string {
  return token.slice(0, 8);
}
