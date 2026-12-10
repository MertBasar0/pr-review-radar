import path from "node:path";
import { readRecord } from "./state-files.mjs";

export async function readOperatorLanguage(root) {
  const live = process.env.PR_REVIEW_RADAR_HUD_LANG;
  if (live === "tr" || live === "en") return live;
  const prefs = await readRecord(path.join(root, "state", "hud-prefs.json")).catch((error) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  if (prefs?.lang === "tr" || prefs?.lang === "en") return prefs.lang;
  return Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith("tr")
    ? "tr"
    : "en";
}

const reason =
  "The operator reads the result in their HUD language and explicitly approves any text sent to a repository.";

export function responseLanguageRule(language) {
  const name = language === "tr" || language === "Turkish" ? "Turkish (Türkçe)" : "English";
  const label = name.startsWith("Turkish") ? "Sonraki adım" : "Next step";
  return `Write the full reply to the operator in ${name}, including the explanation, next step and handoff-result.summaryDelta. When there is a next step, put one concrete recommendation naming who should act on its own line outside any code block, prefixed with '${label}: '. An explicit language request from the operator takes precedence. Write proposed GitHub text in the requested publication language or the repository's language. Preserve code, identifiers, JSON keys and machine-readable values.`;
}

export function publicationAdvice(language) {
  return {
    instruction:
      responseLanguageRule(language) +
      " Put requested publication drafts in the fenced handoff-result JSON publications array. Use kind pr_comment or issue_comment, target owner/repo#N and body with the exact proposed text. Leave posting and pushing to the operator.",
    reason,
  };
}
