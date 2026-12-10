// Only operator-facing prose can supply a recommendation. Quoted replies, diffs and
// structured receipts may describe other turns and must never become instructions.
export function extractAgentRecommendation(reply) {
  if (typeof reply !== "string") return null;
  const label = /^(?:#{1,6}\s+|[-*]\s+)?(?:\*{1,2})?(?:önerilen sonraki adım|sonraki adım|sıradaki adım|önerim|recommended next step|next step)(?=[:\s*]|$)(?:\*{1,2})?\s*(?::\s*(?:\*{1,2})?\s*|$)(.*)$/iu;
  let fence = null;
  let waiting = false;
  for (const line of reply.split(/\r?\n/)) {
    const trimmed = line.trim();
    const delimiter = trimmed.match(/^(`{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length) fence = null;
      waiting = false;
      continue;
    }
    if (fence || !trimmed) continue;
    if (/^(?:>|#{1,6}\s| {4}|\t)/.test(line) && !label.test(trimmed)) {
      waiting = false;
      continue;
    }
    if (/^\s*>|^(?: {4}|\t)/.test(line)) continue;
    const match = trimmed.match(label);
    if (!match && !waiting) continue;
    const raw = match ? match[1] : trimmed.replace(/^[-*]\s+/, "");
    waiting = !raw;
    if (waiting) continue;
    const prose = raw.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1").replace(/[`*]/g, "").trim();
    if (!prose) continue;
    const sentence = prose.match(/^.*?[.!?](?=\s+[\p{Lu}]|$)/u)?.[0] || prose;
    return sentence.length > 420 ? sentence.slice(0, 419).replace(/\s+\S*$/u, "") + "…" : sentence;
  }
  return null;
}
