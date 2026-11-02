// Shared deterministic change-analysis seam for TypeScript/Rust parity work.
// Surfaces depend on this contract, not the language implementing it.
import { buildChangeFacts, buildChangeGroups, type BuildChangeGroupsInput } from "./changeGroups.js";
import { ClaimBundleSchema, verifyClaimBundle, type ClaimVerificationResult } from "./claimVerification.js";
import type { ChangeFact, ChangeGroup, Ticket } from "../types/ticket.js";

export interface ChangeEngine {
  analyze(input: BuildChangeGroupsInput): { facts: ChangeFact[]; groups: ChangeGroup[] };
  verifySummary(bundle: unknown, ticket: Ticket): ClaimVerificationResult;
}

export class TypeScriptChangeEngine implements ChangeEngine {
  analyze(input: BuildChangeGroupsInput): { facts: ChangeFact[]; groups: ChangeGroup[] } {
    return {
      facts: buildChangeFacts(input),
      groups: buildChangeGroups(input),
    };
  }

  verifySummary(bundle: unknown, ticket: Ticket): ClaimVerificationResult {
    return verifyClaimBundle(ClaimBundleSchema.parse(bundle), ticket);
  }
}
