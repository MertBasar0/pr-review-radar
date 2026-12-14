import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { acquireFileLock, readRecord as readState } from "./state-files.mjs";
export { readState };

export async function withStateLock(file, fn) {
  const held = await acquireFileLock(file + ".writers", 12_000);
  if (!held.acquired) throw new Error("Watch state is busy: " + file);
  try {
    // A pre-upgrade writer may still be active. Its orphaned .reclaim directory
    // has no ownership information and can never prevent the new ticket protocol.
    const old = file + ".write-lock";
    const stat = await fs.stat(old).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (stat && Date.now() - stat.mtimeMs < 10 * 60_000) {
      const owner = await readState(old);
      if (owner) {
        let active = true;
        if (owner.platform === process.platform && owner.host === os.hostname()) {
          try {
            process.kill(owner.pid, 0);
          } catch (e) {
            if (e.code === "ESRCH") active = false;
          }
        }
        if (active) throw new Error("Previous watch writer is still active: " + file);
      }
    }
    return await fn();
  } finally {
    await held.release();
  }
}

const key = (x, repo) => [(x.repo || repo).toLowerCase(), x.kind, Number(x.number)].join("#");
export function mergeSweep({
  before,
  latest,
  observed,
  requested,
  repo,
  candidates,
  examined,
  started,
}) {
  if (latest?.lastSweepStarted && latest.lastSweepStarted > started) return null;
  const index = (list) => new Map((list || []).map((x) => [key(x, repo), x]));
  const initial = index([...(before?.tracked || []), ...(before?.archived || [])]);
  const live = index([...(latest?.tracked || []), ...(latest?.archived || [])]);
  const verified = index(observed);
  for (const item of requested) {
    const id = key(item, repo);
    if (initial.has(id) && !live.has(id)) continue; // explicitly untracked during sweep
    if ((latest?.untracked || []).includes(id)) continue;
    const updated = verified.get(id);
    if (updated) live.set(id, updated);
    else if (!live.has(id)) live.set(id, item);
  }
  const all = [...live.values()];
  const terminal = (x) => ["CLOSED", "MERGED"].includes(x.state);
  const removedCandidates = new Set(
    (before?.activeCandidates || [])
      .filter((c) => !(latest?.activeCandidates || []).some((x) => x.number === c.number))
      .map((c) => c.number),
  );
  for (const c of latest?.claimedIssues || []) removedCandidates.add(c.number);
  return {
    ...latest,
    version: 2,
    repo,
    updatedAt: new Date().toISOString(),
    lastSweepStarted: started,
    tracked: all.filter((x) => !terminal(x)),
    archived: all.filter(terminal),
    activeCandidates: candidates.filter((c) => !removedCandidates.has(c.number)).slice(0, 25),
    seenIssues: [...new Set([...examined, ...(latest?.seenIssues || [])])].slice(0, 200),
    claimedIssues: latest?.claimedIssues || [],
  };
}

async function sessionRecords(dir, pattern) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return Promise.all(
    names
      .filter((n) => pattern.test(n))
      .map((n) => readState(path.join(dir, n))),
  );
}

export async function boundPrs(stateDir, repo) {
  const [local, robo] = await Promise.all([
    sessionRecords(path.join(stateDir, "handoffs"), /^session-issue-\d+\.json$/),
    sessionRecords(path.join(stateDir, "robo-work"), /^[\w.-]+\+[\w.-]+\+\d+\.json$/),
  ]);
  const numbers = new Set();
  for (const row of local) {
    if (row?.repo?.toLowerCase() === repo.toLowerCase()) numbers.add(row.prNumber);
  }
  for (const row of robo) {
    if (row?.repo?.toLowerCase() !== repo.toLowerCase()) continue;
    const number = row.prStatus?.number ?? row.publication?.prNumber;
    const url = row.prStatus?.url ?? row.publication?.prUrl;
    if (url?.toLowerCase() === `https://github.com/${repo}/pull/${number}`.toLowerCase()) numbers.add(number);
  }
  return [...numbers].filter(n => Number.isSafeInteger(n) && n > 0).map(number => ({ kind:"pr", number, repo }));
}
