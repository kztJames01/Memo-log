// Typed memory card store (F-9). Local, reference-anchored, atomic writes.
//
// Cards live in `.memo-log/cards.json`. IDs are a hash of type, scope,
// content and refs, so the same card always has the same id. Content comes
// only from the user.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomicSync } from "./atomicWrite.js";
import { CliError, ExitCode } from "./errors.js";
import {
  CardSchema,
  CardsFileSchema,
  CARD_REF_PATTERN,
  type Card,
  type CardScope,
  type CardType,
  type PortableCard,
} from "../types/cards.js";

export const CARDS_PATH = ".memo-log/cards.json";

export function cardsPath(rootDir: string): string {
  return join(rootDir, CARDS_PATH);
}

export function loadCards(rootDir: string): Card[] {
  const file = cardsPath(rootDir);
  if (!existsSync(file)) {
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new CliError(`${CARDS_PATH} is not valid JSON.`, ExitCode.ConfigError);
  }
  const parsed = CardsFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError(`${CARDS_PATH} failed validation: ${parsed.error.issues[0]?.message ?? "invalid"}`, ExitCode.ConfigError);
  }
  return parsed.data.cards;
}

function writeCards(rootDir: string, cards: readonly Card[]): void {
  const sorted = [...cards].sort((a, b) => a.id.localeCompare(b.id));
  writeFileAtomicSync(
    cardsPath(rootDir),
    `${JSON.stringify({ version: 1, cards: sorted }, null, 2)}\n`,
  );
}

/** Accept `src/a.ts:12` as shorthand for `[src/a.ts:12]`. */
export function normalizeCardRef(ref: string): string {
  const trimmed = ref.trim();
  if (/^[^\s\[\]]+:\d+(?::\d+)?$/.test(trimmed) && !trimmed.startsWith("sha256:")) {
    return `[${trimmed}]`;
  }
  if (!CARD_REF_PATTERN.test(trimmed)) {
    throw new CliError(
      `Invalid ref "${ref}". Use file:line, a commit sha, a ticket id, or sha256:<hash>.`,
      ExitCode.ConfigError,
    );
  }
  return trimmed;
}

export function createCardId(input: {
  type: CardType;
  scope: CardScope;
  scopeTarget?: string | undefined;
  content: string;
  refs: readonly string[];
}): string {
  const digest = createHash("sha256")
    .update(
      [
        input.type,
        input.scope,
        input.scopeTarget ?? "",
        input.content,
        [...input.refs].sort().join("\n"),
      ].join("\0"),
    )
    .digest("hex");
  return `C-${digest.slice(0, 12)}`;
}

/** Per-card content hash used in portable exports so consumers can verify. */
export function cardHash(card: Card): string {
  return createHash("sha256")
    .update(
      JSON.stringify([card.id, card.type, card.scope, card.scopeTarget ?? null, card.content, [...card.refs].sort()]),
    )
    .digest("hex");
}

export interface AddCardInput {
  rootDir: string;
  type: CardType;
  content: string;
  refs: readonly string[];
  scope: CardScope;
  scopeTarget?: string | undefined;
  replaces?: string | undefined;
  now?: string | undefined;
}

export function addCard(input: AddCardInput): Card {
  const content = input.content.trim();
  if (content.length === 0) {
    throw new CliError("Card content is required.", ExitCode.ConfigError);
  }
  if (input.refs.length === 0) {
    throw new CliError("At least one --ref is required for every card.", ExitCode.ConfigError);
  }
  const refs = [...new Set(input.refs.map(normalizeCardRef))].sort();
  const scopeTarget = input.scopeTarget?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (input.scope !== "repo" && (scopeTarget === undefined || scopeTarget.length === 0)) {
    throw new CliError(`--scope ${input.scope} needs --target.`, ExitCode.ConfigError);
  }
  if (input.scope === "folder" && scopeTarget !== undefined) {
    if (scopeTarget.startsWith("/") || scopeTarget.split("/").some((part) => part === "..")) {
      throw new CliError("Folder target must be relative and stay inside the project.", ExitCode.ConfigError);
    }
  }
  if (input.scope === "ticket" && scopeTarget !== undefined && !/^T-[0-9a-f]{12}$/.test(scopeTarget)) {
    throw new CliError("Ticket target must look like T-<12 hex>.", ExitCode.ConfigError);
  }

  const existing = loadCards(input.rootDir);
  const id = createCardId({
    type: input.type,
    scope: input.scope,
    scopeTarget: input.scope === "repo" ? undefined : scopeTarget,
    content,
    refs,
  });
  if (existing.some((card) => card.id === id)) {
    throw new CliError(`Card ${id} already exists.`, ExitCode.ConfigError);
  }

  const now = input.now ?? new Date().toISOString();
  let next = existing;
  if (input.replaces !== undefined) {
    const old = existing.find((card) => card.id === input.replaces);
    if (!old) {
      throw new CliError(`Card to replace not found: ${input.replaces}`, ExitCode.ConfigError);
    }
    if (old.replacedBy !== undefined) {
      throw new CliError(`Card ${old.id} was already replaced by ${old.replacedBy}.`, ExitCode.ConfigError);
    }
    next = existing.map((card) => (card.id === old.id ? { ...card, replacedBy: id } : card));
  }

  const card = CardSchema.parse({
    id,
    type: input.type,
    content,
    refs,
    scope: input.scope,
    ...(input.scope !== "repo" && scopeTarget !== undefined ? { scopeTarget } : {}),
    ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
    createdFrom: "explicit",
    createdAt: now,
  });
  writeCards(input.rootDir, [...next, card]);
  return card;
}

export interface CardFilter {
  type?: CardType | undefined;
  scope?: CardScope | undefined;
  includeReplaced?: boolean | undefined;
}

const TYPE_ORDER: Record<CardType, number> = { constraint: 0, decision: 1, convention: 2, preference: 3 };

/** Stable order: type priority, then id. */
export function listCards(rootDir: string, filter: CardFilter = {}): Card[] {
  return loadCards(rootDir)
    .filter((card) => filter.includeReplaced === true || card.replacedBy === undefined)
    .filter((card) => filter.type === undefined || card.type === filter.type)
    .filter((card) => filter.scope === undefined || card.scope === filter.scope)
    .sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.id.localeCompare(b.id));
}

export function getCard(rootDir: string, id: string): Card | null {
  return loadCards(rootDir).find((card) => card.id === id) ?? null;
}

export interface CardScopeQuery {
  file?: string | undefined;
  ticketId?: string | undefined;
}

/** Scope resolution: repo cards always apply; folder cards when file is inside; ticket cards on id match. */
export function cardsForScope(rootDir: string, query: CardScopeQuery, limit = 10): Card[] {
  const file = query.file?.replace(/\\/g, "/");
  return listCards(rootDir)
    .filter((card) => {
      if (card.scope === "repo") return true;
      if (card.scope === "folder") {
        return file !== undefined && card.scopeTarget !== undefined &&
          (file === card.scopeTarget || file.startsWith(`${card.scopeTarget}/`));
      }
      return query.ticketId !== undefined && card.scopeTarget === query.ticketId;
    })
    .slice(0, limit);
}

export function toPortableCard(card: Card): PortableCard {
  return {
    id: card.id,
    type: card.type,
    scope: card.scope,
    ...(card.scopeTarget !== undefined ? { scopeTarget: card.scopeTarget } : {}),
    content: card.content,
    refs: [...card.refs],
    hash: cardHash(card),
  };
}

export function renderCardsMarkdown(cards: readonly Card[]): string {
  if (cards.length === 0) {
    return "No cards.";
  }
  const lines = [`# Memory cards (${cards.length})`, ""];
  for (const card of cards) {
    const scope = card.scopeTarget !== undefined ? `${card.scope}:${card.scopeTarget}` : card.scope;
    lines.push(`- \`${card.id}\` **${card.type}** (${scope}) ${card.content}`);
    lines.push(`  - refs: ${card.refs.join(", ")}`);
    lines.push(`  - hash: ${cardHash(card)}`);
  }
  return lines.join("\n");
}
