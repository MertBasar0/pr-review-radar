export type OwnerKind = "unassigned" | "local" | "robo";

export type OwnerConstraint = "unassigned" | "local" | "robo" | "active_owner" | "any";

export type CaseRole = "authored_pr" | "coauthored_pr" | "reviewed_pr" | "issue_work";

export type DomainId =
  | "intake"
  | "collaboration"
  | "recovery"
  | "verification"
  | "pull_request"
  | "external_review";

export type ResponseMode =
  | "free_conversation"
  | "guided_decision"
  | "verification_gate"
  | "draft_approval"
  | "session_recovery"
  | "lifecycle_closure";

export type ActionId =
  | "open_pr"
  | "compose_message"
  | "claim_and_start_local"
  | "start_robo_work"
  | "stand_down_duplicate"
  | "send_free_turn_message"
  | "resolve_guided_decision"
  | "consult_peer_agent"
  | "inject_consult_note"
  | "transfer_ownership"
  | "resume_paused_owner"
  | "renew_session_budget"
  | "repair_worktree_and_verify"
  | "attach_and_reconcile_turn"
  | "retry_held_desktop_turn"
  | "run_independent_verification"
  | "request_check_fix_from_owner"
  | "narrow_candidate_scope"
  | "collect_external_proof"
  | "publish_new_pr"
  | "push_pr_update"
  | "prepare_ci_approval_request"
  | "resolve_conflict_with_owner"
  | "address_review_feedback"
  | "approve_publications"
  | "archive_and_clean"
  | "inspect_reviewed_pr_updates"
  | "draft_reviewer_verdict"
  | "dismiss_reviewed_pr";

export const ALLOWED_INTENT_ACTIONS: ReadonlySet<ActionId> = new Set<ActionId>([
  "claim_and_start_local",
  "start_robo_work",
  "stand_down_duplicate",
  "send_free_turn_message",
  "resolve_guided_decision",
  "consult_peer_agent",
  "inject_consult_note",
  "transfer_ownership",
  "resume_paused_owner",
  "renew_session_budget",
  "repair_worktree_and_verify",
  "attach_and_reconcile_turn",
  "retry_held_desktop_turn",
  "run_independent_verification",
  "request_check_fix_from_owner",
  "narrow_candidate_scope",
  "collect_external_proof",
  "publish_new_pr",
  "push_pr_update",
  "prepare_ci_approval_request",
  "resolve_conflict_with_owner",
  "address_review_feedback",
  "approve_publications",
  "archive_and_clean",
  "inspect_reviewed_pr_updates",
  "draft_reviewer_verdict",
  "dismiss_reviewed_pr",
]);

export interface WorkIdentity {
  caseKey: string; // canonical "<owner>/<repo>#<number>" lowercase
  repo: string;
  number: number;
  originKind: "issue" | "pull_request";
  caseRole: CaseRole;
  prAuthor?: string | null;
  title: string;
  url?: string;
}

export interface AgentOwner {
  kind: OwnerKind;
  provider?: string;
  targetId?: string;
  label: string;
  shortLabel: string;
  handoffId?: string | null;
  requestId?: string | null;
  turnId?: string | null;
  turnNumber?: number | null;
  maxTurns?: number | null;
  worktreePath?: string | null;
  remoteSessionKey?: string | null;
  remoteSessionUrl?: string | null;
}

export interface PausedOwnerRecord {
  pausedId: string;
  owner: AgentOwner;
  pausedAt: string;
  reason: string;
  lastHeadSha: string | null;
  estimatedBytes: number;
}

export interface ConsultationTurn {
  turnNumber: number;
  turnId: string | null;
  operationId: string | null;
  question: string;
  answer: string;
  createdAt?: string;
  injectedToActiveOwner?: boolean;
}

export interface ConsultationThread {
  consultId: string;
  peerKind: "local" | "robo";
  peerLabel: string;
  targetId?: string;
  handoffId?: string | null;
  chatKey?: string | null;
  turns: ConsultationTurn[];
  updatedAt: string;
}

export interface ContextAttachment {
  attachmentId: string;
  kind: "consult_note" | "pr_comment" | "ci_summary";
  sourceLabel: string;
  consultId?: string;
  consultTurnNumber?: number;
  content: string;
  createdAt: string;
}

export interface CheckRunEvidence {
  command: string;
  exitCode: number | null;
  log?: string;
}

export interface GitWorkspaceFacts {
  worktreePath: string | null;
  externalWorktree?: boolean; // true for user/Antigravity/Codex worktrees outside state/worktrees/ (never deleted on cleanup!)
  candidateSha: string | null;
  baseSha: string | null;
  branch: string | null;
  fork: string | null;
  verificationState: "verified" | "pending" | "unverified" | "failed";
  verificationError: string | null;
  worktreePathMismatch: boolean;
  scopeDriftDetected: boolean;
  unrelatedUpstreamCommits: number;
  approvedFileCount: number | null;
  currentFileCount: number | null;
  productionLocDelta: number | null;
  testLocDelta: number | null;
  checks: CheckRunEvidence[];
  estimatedBytes: number;
}

export interface BridgeSessionFacts {
  phase:
    | "idle"
    | "starting"
    | "running"
    | "verification_pending"
    | "uncertain"
    | "held_permission"
    | "quota_exhausted"
    | "failed"
    | "stopped"
    | "blocked"
    | "settled"
    | "published";
  dispatchState: string | null;
  directiveAction: string | null;
  directiveReason: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  remainingTurnBudget: number | null;
  maxTurns: number | null;
  duplicateThirdPartyPrNumber: number | null;
}

export interface PullRequestBinding {
  number: number;
  url: string;
  branch: string | null;
  base: string;
  fork: string | null;
  author: string | null;
}

export interface PullRequestFacts {
  binding: PullRequestBinding | null;
  state: "open" | "merged" | "closed" | null;
  isDraft: boolean;
  headSha: string | null;
  baseSha: string | null;
  mergeState: "CLEAN" | "DIRTY" | "BEHIND" | "BLOCKED" | "UNKNOWN" | null;
  gateOnly?: boolean;
  reviewDecision?: string | null;
  ciState: "passing" | "gate_failed" | "failing" | "action_required" | "pending" | "unknown";
  actionRequiredWorkflowCount: number;
  failingCheckNames: string[];
  clawSweeperRating: string | null;
  needsExternalProof: boolean;
  pendingReviewFeedback: string | null;
  changedFiles: number | null;
}

export interface DecisionOptionSpec {
  id: string;
  badge: string;
  title: string;
  effect: string;
}

export interface PublicationDraftSpec {
  id: string;
  kind: "new_pr" | "pr_push" | "pr_body" | "pr_comment" | "issue_comment" | "rereview";
  target: string;
  body: string;
  selected: boolean;
  scrubClean: boolean;
  scrubIssues: string[];
}

export type TurnDisposition =
  | "conversational_turn"
  | "needs_operator_decision"
  | "candidate_ready"
  | "publications_drafted"
  | "duplicate_or_no_change"
  | "blocked_external";

export interface AssistantTurnProposal {
  actionId: ActionId;
  verb?: string;
  detail?: string;
  rationale: string;
  responseMode: ResponseMode;
  options?: DecisionOptionSpec[];
  publications?: PublicationDraftSpec[];
  draftFixPrompt?: string;
  ciApprovalNote?: string;
  quickPrompts?: string[];
}

export interface AssistantTurnEnvelope {
  turnId: string;
  handoffId: string;
  turnNumber: number;
  speaker: "agent" | "user" | "system";
  ownerKind?: OwnerKind;
  ownerLabel: string;
  markdownReply: string;
  disposition?: TurnDisposition;
  nextActionProposal?: AssistantTurnProposal;
  createdAt: string;
}

export interface CleanupTarget {
  role: "active_owner" | "paused_owner" | "consultation";
  ownerKind: OwnerKind;
  label: string;
  sessionRef: string | null;
  path: string | null;
  estimatedBytes: number;
}

export interface PrimaryCtaView {
  actionId: ActionId;
  domainId: DomainId;
  verb: string;
  detail: string;
  rationale: string;
  requiredOwner: OwnerConstraint;
  responseMode: ResponseMode;
  mutatesGitHub: boolean;
  guardOverrodeProposal: boolean;
}

export interface SecondaryActionView {
  actionId: ActionId;
  label: string;
  description: string;
  category: "consult" | "transfer" | "paused" | "lifecycle";
  targetPeerKind?: OwnerKind;
  pausedId?: string;
}

export interface ResponseStagePayload {
  mode: ResponseMode;
  supportsInlineFreeChat: boolean;
  options?: DecisionOptionSpec[];
  selectedOptionId?: string;
  publications?: PublicationDraftSpec[];
  ciApprovalNote?: string | null;
  draftFixPrompt?: string | null;
  quickPrompts?: string[];
  recovery?: {
    faultCode: string;
    faultDetail: string;
    preservedHandoffId: string | null;
    preservedCommitSha: string | null;
    zeroDuplicateSendGuarantee: boolean;
  };
  closureTargets?: CleanupTarget[];
}

export type HarnessWindowKind = "antigravity" | "codex" | "claude" | "openclaw_terminal";

export interface OpenHarnessWindowInfo {
  harnessKind: HarnessWindowKind;
  processName: string;
  pid: number;
  windowTitle: string;
}

export interface ResumeSessionSpec {
  assistantKind: "codex" | "claude" | "agy";
  sessionId: string;
  runtime: "win32" | "wsl";
  cwd?: string | null;
  label?: string;
}

export interface PriorAssistantSessionHint {
  assistantKind: "antigravity" | "agy" | "codex" | "claude" | "clawhandoff";
  sessionId: string;
  runtime?: "win32" | "wsl" | "ide";
  label: string;
  conversationTitle?: string | null;
  summary: string | null;
  windowTitleHint?: string | null;
  cwd: string | null;
  matchedBy: "worktree" | "pr_number" | "branch";
  lastActivityAt: string;
  canContinueInHud: boolean;
}

export interface DetectedAgentTargetView {
  id: string;
  label: string;
  runtime: "win32" | "wsl" | "ide";
  transport: "codex" | "acp" | "ide_clipboard";
  ready: boolean;
  supportsWorktree: boolean;
}

export interface SurfaceOpportunityView {
  title: string;
  detail: string;
  refs: string[];
  primaryIssueNumber: number | null;
}

export interface SurfaceOpenIssueView {
  number: number;
  title: string;
  author: string | null;
  commentsCount: number;
  labels: string[];
  priority: string | null;
  rating: string | null;
  noNewFixPr: boolean;
  linkedPrOpen?: boolean;
  updatedAt: string | null;
  url: string;
}

export interface CandidateIssueView {
  number: number;
  repo: string;
  title: string;
  priorityFocus: boolean;
  priority: string | null;
  issueRating: string | null;
  impactLabels: string[];
  extractedPaths: string[];
  url: string;
}

export interface SurfaceDiscoverySnapshot {
  brief: {
    topic: string;
    title: string;
    repo: string;
    generatedAt: string;
    verifiedAt?: string | null;
    generatedBy: string;
    counts: {
      mergedPrsSampled: number;
      openPrs: number;
      openIssues: number;
      localMatchedFiles: number;
    };
    statusCommentary: string;
    watchedPaths: string[];
    opportunities: SurfaceOpportunityView[];
    openIssues: SurfaceOpenIssueView[];
    activeDevelopers: Array<{ handle: string; stats: string; roleSummary: string }>;
  } | null;
  candidates: CandidateIssueView[];
  candidatesCapturedAt?: string | null;
  analysisRunning: boolean;
  analysisTopic: string | null;
  analysisError: string | null;
}

export type AutomationOperationStage =
  | "sweep"
  | "claimed"
  | "working"
  | "verifying"
  | "pr_opened"
  | "skipped"
  | "stopped"
  | "error";

export interface AutomationOperationEntry {
  operationId: string;
  timestamp: string;
  caseKey: string | null;
  repo: string;
  issueNumber: number | null;
  issueTitle: string | null;
  stage: AutomationOperationStage;
  stageLabel: string;
  summary: string;
  prNumber: number | null;
  prUrl: string | null;
  agentLabel: string | null;
}

export interface AutomationOpenedPrEntry {
  repo: string;
  issueNumber: number;
  issueTitle: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  headSha: string;
  openedAt: string;
  agentLabel: string;
}

export interface AutomationStatusView {
  enabled: boolean;
  targetAgentId: string;
  targetAgentLabel: string;
  intervalSec: number;
  sessionStartedAt: string | null;
  lastTickAt: string | null;
  nextTickAt: string | null;
  tickInProgress: boolean;
  activeCaseKey: string | null;
  activeIssueNumber: number | null;
  currentPhaseSummary: string;
  stats: {
    sweepsCount: number;
    claimedCount: number;
    openedPrCount: number;
    skippedOrStoppedCount: number;
  };
  openedPrs: AutomationOpenedPrEntry[];
  operations: AutomationOperationEntry[];
}

export type CaseVerdictTone = "err" | "warn" | "ok" | "rev" | "run" | "sig";

export interface CaseVerdictView {
  stamp: string;
  tone: CaseVerdictTone;
  sentence: string;
}

export interface WorkCaseView {
  identity: WorkIdentity;
  verdict: CaseVerdictView;
  urgency: "your_turn" | "waiting" | "archived";
  activeDomain: DomainId;
  activeDomainLabel: string;
  activeOwner: AgentOwner;
  pausedOwners: PausedOwnerRecord[];
  priorSessions?: PriorAssistantSessionHint[];
  ownershipEnvelopeBadge: string;
  telemetry: {
    prNumber: number | null;
    rating: string | null;
    ciSummary: string;
    mergeSummary: string;
    locSummary: string | null;
    headSha: string | null;
    consultationTurnCount: number; // strictly read-only counter per Craft #2 (no primary consult button!)
  };
  gitFacts: GitWorkspaceFacts;
  prFacts: PullRequestFacts;
  turns: AssistantTurnEnvelope[];
  contextAttachments: ContextAttachment[];
  consultations: ConsultationThread[];
  responseStage: ResponseStagePayload;
  primaryAction: PrimaryCtaView | null;
  secondaryActions: SecondaryActionView[];
  legalActionIds: ActionId[];
  archived: boolean;
  cleanedAt: string | null;
  updatedAt: string;
}

export interface IntentMessage {
  expectedCandidateSha?: string | null;
  expectedPrHead?: string | null;
  intentId: string;
  caseKey: string;
  actionId: ActionId;
  expectedHandoffId?: string | null;
  expectedTurnId?: string | null;
  messageText?: string;
  selectedOptionId?: string;
  selectedPublicationIds?: string[];
  consultId?: string;
  consultTurnNumber?: number;
  nextOwner?: AgentOwner;
  targetAgentId?: string;
  resumeSession?: ResumeSessionSpec;
  postClaimComment?: boolean;
  allowAnalysisOnly?: boolean;
  overrideClaimCheck?: boolean;
  pausedId?: string;
  cleanDisk?: boolean;
  forceCleanDirty?: boolean;
}

export interface SharedFateReceiptEntry {
  role: "active_owner" | "paused_owner" | "consultation";
  label: string;
  path: string | null;
  estimatedBytes: number;
  actionTaken: "archived" | "archived_and_cleaned";
}

export interface ActionReceipt {
  ok: boolean;
  intentId: string;
  caseKey: string;
  actionId: ActionId;
  summary: string;
  errorCode?: string;
  clipboardText?: string;
  sharedFateTargets?: SharedFateReceiptEntry[];
  updatedAt: string;
}

export function canonicalCaseKey(repo: string, number: number): string {
  const cleanRepo = String(repo || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/.test(cleanRepo) || !Number.isSafeInteger(number) || number < 1) {
    throw Object.assign(new Error(`Invalid case identity "${repo}#${number}".`), {
      code: "INVALID_CASE_IDENTITY",
    });
  }
  return `${cleanRepo}#${number}`;
}

/**
 * Scrubs outgoing GitHub publication text for local filesystem paths, tokens, and unwanted AI trailers
 * per #201741 Security & Publication gate.
 */
export function scrubPublicationText(body: string): { clean: boolean; issues: string[] } {
  const issues: string[] = [];
  if (/[A-Za-z]:\\Users\\|\/mnt\/[a-z]\/Users\/|\/home\/[a-z0-9_-]+\/\./i.test(body)) {
    issues.push("local_user_path");
  }
  if (/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/.test(body)) {
    issues.push("credential_token");
  }
  if (/Co-Authored-By:\s*Claude|Generated with \[?Claude/i.test(body)) {
    issues.push("disallowed_ai_attribution");
  }
  return { clean: issues.length === 0, issues };
}
