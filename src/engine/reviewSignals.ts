// In-process fan-out so a running review page hears ticket writes from the CLI,
// MCP, and serve. The payload is a change signal only; the page refetches.
import { resolve } from "node:path";

type ReviewListener = (target: string, hash: string) => void;

const listeners = new Map<string, Set<ReviewListener>>();

export function onReviewSignal(rootDir: string, listener: ReviewListener): () => void {
  const key = resolve(rootDir);
  const group = listeners.get(key) ?? new Set<ReviewListener>();
  group.add(listener);
  listeners.set(key, group);
  return () => {
    group.delete(listener);
    if (group.size === 0) {
      listeners.delete(key);
    }
  };
}

export function emitReviewSignal(rootDir: string, target: string, hash: string): void {
  const group = listeners.get(resolve(rootDir));
  if (group === undefined) return;
  for (const listener of group) {
    listener(target, hash);
  }
}
