import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildHandoffArtifacts } from "../scripts/handoff-launcher.mjs";
import { readOperatorLanguage } from "../scripts/operator-language.mjs";

test("initial requests use the active HUD language for private replies while preserving public drafts", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-language-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "state"));
  await fs.writeFile(path.join(root, "state", "hud-prefs.json"), '\uFEFF{"lang":"tr"}');
  const previous = process.env.PR_REVIEW_RADAR_HUD_LANG;
  t.after(() => {
    if (previous === undefined) delete process.env.PR_REVIEW_RADAR_HUD_LANG;
    else process.env.PR_REVIEW_RADAR_HUD_LANG = previous;
  });
  delete process.env.PR_REVIEW_RADAR_HUD_LANG;
  const lang = await readOperatorLanguage(root);
  assert.equal(lang, "tr");
  const { envelope } = buildHandoffArtifacts({
    repo: "org/repo",
    issue: { number: 1, title: "Fixture" },
    labels: [],
    extractedPaths: [],
    pinnedBaseCommitSha: "a".repeat(40),
    operatorLanguage: lang,
  });
  const rule = envelope.advisoryInstructions[0];
  assert.match(rule.instruction, /full reply to the operator in Turkish/);
  assert.match(rule.instruction, /handoff-result\.summaryDelta/);
  assert.match(rule.instruction, /explicit language request/);
  assert.match(rule.instruction, /requested publication language or the repository's language/);
  process.env.PR_REVIEW_RADAR_HUD_LANG = "en";
  assert.equal(await readOperatorLanguage(root), "en");
});
