import path from "node:path";
import { readRecord } from "./state-files.mjs";

export function workSlug(repo, issue) {
  const slug = String(repo).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/.test(slug) || [".", ".."].includes(slug.split("/")[1]) ||
      !Number.isSafeInteger(issue) || issue < 1) throw new Error("Geçersiz depo veya issue numarası.");
  return slug.replace("/", "+") + "+" + issue;
}

function markerFile(root, repo, issue, kind, suffix) {
  if (!["local", "robo", "consult"].includes(kind)) throw new Error("Geçersiz iş türü.");
  return path.join(root, "state", "work-lifecycle", kind + "-" + workSlug(repo, issue) + "." + suffix + ".json");
}
export const cleanupMarkerFile = (root, repo, issue, kind) => markerFile(root, repo, issue, kind, "cleanup");
export const archiveMarkerFile = (root, repo, issue, kind) => markerFile(root, repo, issue, kind, "archive");

export async function assertWorkWritable(root, repo, issue, kind, identity = {}) {
  const marker = await readRecord(cleanupMarkerFile(root, repo, issue, kind));
  if (!marker) return;
  if (marker.status !== "cleaned") throw Object.assign(new Error("Bu işin temizliği devam ediyor. Arşivden sonucunu kontrol edin."), { code: "CLEANUP_IN_PROGRESS" });
  const retired = new Set([marker.requestId, marker.handoffId, marker.turnId, marker.operationId, ...(marker.retiredIds || [])].filter(Boolean));
  if ([identity.requestId, identity.handoffId, identity.turnId, identity.operationId].some(id => id && retired.has(id))) {
    throw Object.assign(new Error("Bu işlem temizlenmiş bir çalışmaya ait. Önceki talimat yeniden gönderilemez."), { code: "WORK_CLEANED" });
  }
}
