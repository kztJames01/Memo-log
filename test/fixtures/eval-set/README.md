# Context evaluation set (Day 4)

Twenty hand-labelled tasks (10 TypeScript/JavaScript, 10 Python) used by `test/context-eval.test.ts` and
`scripts/eval-context.ts`. Fixture projects are small and synthetic; every example runs in a temporary,
non-Git copy of its project (the dev script `git init`s its own scratch copy to measure a raw `git diff`).

`labels.json` lists, per example, the evidence the retrieval contract promises (`required`), documented
misses the contract does not promise (`expectedMiss`, asserted to really be missing so the label cannot go
stale), acceptable extras, forbidden selections or claims, and structural expectations (no-match, parse
errors, unresolved imports, ranking, related tests, budget omissions).

Labels were written from the fixture sources and the documented contract, not copied from tool output.
Where the contract promises nothing (for example a symbol in a file that does not parse), the example says
so in `expectedMiss` instead of lowering the bar elsewhere.
