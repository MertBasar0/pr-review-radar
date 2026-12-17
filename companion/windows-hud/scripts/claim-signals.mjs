// Decides whether an issue comment claims the work, as opposed to sharing evidence or asking.
// A reporter's logs, a reproduction or a question must not block a handoff; only an explicit
// "I'm working on this" style statement, an assignment or an open PR does.

const BOT_LOGINS = new Set(["clawsweeper", "github-actions", "dependabot", "openclaw-bot", "roboclaw-bot"]);

export function isBotLogin(login) {
  const l = String(login ?? "").trim().toLowerCase();
  return !l || l.endsWith("[bot]") || BOT_LOGINS.has(l);
}

const CLAIM_PATTERNS = [
  /\b(i['’]?m|i am|we['’]?re|we are)\s+(now\s+)?(working on|looking into|on (this|it)|taking (this|it)|picking (this|it) up|fixing|preparing a (pr|fix|patch))\b/i,
  /\b(i['’]?ll|i will|we['’]?ll|we will|i['’]?m going to|i am going to)\s+(work on (this|it|a fix)|take (this|it)( on)?|pick (this|it) up|fix (this|it)|(open|send|submit|put up|raise) (a |the )?(pr|pull request|fix|patch))\b/i,
  /\b(i['’]?d|i would|we['’]?d|we would)\s+(like|love)\s+to\s+(work on|take|pick up|grab|fix|tackle)\s+(this|it|a fix)\b/i,
  /\b(happy|glad)\s+to\s+(work on|take|pick up|fix|put up a (pr|fix|patch))\b/i,
  /\bstarted\s+working\s+on\s+(this|it|a fix)\b/i,
  /\b(can|may|could) i (take|work on|pick up|grab) (this|it)\b/i,
  /\b(claiming|claimed|i claim|mine to fix)\b/i,
  /\b(assign|assigning)\s+(this\s+)?(to\s+)?me\b/i,
  /\bworking on a (fix|pr|patch)\b/i,
  /\b(pr|fix|patch) (is )?(incoming|coming|in progress|on the way)\b/i,
];

/** True when the comment body states that its author is taking the work. */
export function isClaimComment(body) {
  const text = String(body ?? "")
    // Quoted text and code are someone else's words or logs, not the commenter's claim.
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");
  return CLAIM_PATTERNS.some((re) => re.test(text));
}
