export function validateToken(token: string): boolean {
  // comment-only clarification: validates prefix and minimum length
  return token.startsWith("tok_") && token.length > 8;
}

export function hashRefreshToken(token: string): string {
  return token.slice(0, 8);
}
