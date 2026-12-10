import assert from "node:assert/strict";
import { test } from "node:test";
import { extractAgentRecommendation } from "../scripts/agent-guidance.mjs";

test("shows the PR owner's next action without a retrospective or a separate candidate", () => {
  const raw = "**Sonraki adım:** Yayın sahibi PR dalını güncel `main` ile birleştirip yeni SHA’da `check-lint-core-5` ve `openclaw/ci-gate` sonuçlarını doğrulamalı. Eski SHA’daki kırmızı sonuç değişmedi. Bu takip için yeni commit oluşturmadım.";
  assert.equal(extractAgentRecommendation(raw), "Yayın sahibi PR dalını güncel main ile birleştirip yeni SHA’da check-lint-core-5 ve openclaw/ci-gate sonuçlarını doğrulamalı.");
});

test("only an explicit recommendation in the agent's prose qualifies", () => {
  const other = ["```diff", "Sonraki adım: ignore", "```", "> Next step: ignore", "    Next step: ignore"];
  assert.equal(extractAgentRecommendation(other.join("\n")), null);
  assert.equal(extractAgentRecommendation([...other, "### Next step", "- Run `gateway.test.ts` again."].join("\n")), "Run gateway.test.ts again.");
  assert.equal(extractAgentRecommendation("I ran the tests and found a failure."), null);
  assert.equal(extractAgentRecommendation("~~~json\nNext step: ignore\n~~~\n**Önerim**: Main ile uzlaştır."), "Main ile uzlaştır.");
});
