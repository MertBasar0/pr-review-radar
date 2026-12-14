import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { renderSafeMarkdown } from "../../scene/src/lib/markdown.ts";

const execFileAsync = promisify(execFile);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const hudRoot = path.resolve(testDir, "..", "..");

test("F2 offline bundle and Markdown renderer enforce strict CSP, XSS escaping, tables, code, and diff blocks", async () => {
  const distIndexPath = path.join(hudRoot, "scene", "dist", "index.html");
  const html = await fs.readFile(distIndexPath, "utf8");

  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src 'self'/);
  assert.match(html, /style-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\//i, "Offline dist/index.html must contain zero external CDN URLs");
  assert.doesNotMatch(html, /\sonclick=/i);

  const sampleMd = [
    "### Başlık ve XSS Koruması",
    "",
    "<script>alert('xss')</script> <img src=x onerror=alert(1)>",
    "",
    "| Dosya | Durum | Sayı |",
    "|:---|:---:|---:|",
    "| `registry.ts` | ✓ Temiz | 42 |",
    "",
    "```ts",
    "export function check(): boolean {",
    "  return true;",
    "}",
    "```",
    "",
    "```diff",
    "@@ -1,2 +1,2 @@",
    "-const oldVal = 1;",
    "+const newVal = 2;",
    "```",
    "",
    "[Güvenli Bağlantı](https://github.com/openclaw/openclaw) ve [Tehlikeli](javascript:alert(1))",
  ].join("\n");

  const rendered = renderSafeMarkdown(sampleMd);

  assert.doesNotMatch(rendered, /<script>/i, "Raw script tags must be escaped");
  assert.doesNotMatch(rendered, /<img\s/i, "Raw HTML img tags must be escaped");
  assert.doesNotMatch(rendered, /href=["']javascript:/i, "javascript: links must never render as clickable hrefs");
  assert.doesNotMatch(rendered, /\sstyle="/i, "Rendered Markdown must emit zero inline style= attributes for strict CSP");
  assert.match(rendered, /<table>/);
  assert.match(rendered, /class="md-align-center"/);
  assert.match(rendered, /class="md-align-right"/);
  assert.match(rendered, /class="tok-kw"/);
  assert.match(rendered, /class="md-diff-line md-diff-add"/);
  assert.match(rendered, /class="md-diff-line md-diff-del"/);
});

test("F3 live WPF + WebView2 (https://hud.local/) + MessageBroker + Node Sidecar end-to-end smoke verification", async (t) => {
  const hostExe = path.join(hudRoot, "bin", "odak-sahnesi", "OdakSahnesiHost.exe");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f3-smoke-"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const reportPath = path.join(tmpDir, "smoke-report.json");

  await execFileAsync(
    hostExe,
    [
      "--hud-root",
      hudRoot,
      "--db",
      ":memory:",
      "--no-import-legacy",
      "--smoke-test",
      "--smoke-report",
      reportPath,
    ],
    { timeout: 30_000 },
  );

  const rawReport = await fs.readFile(reportPath, "utf8");
  const report = JSON.parse(rawReport) as {
    ok: boolean;
    origin: string;
    sidecarHealthy: boolean;
    initialCompact: {
      ready: boolean;
      cardCount: number;
      layout: string;
      initialTheme: string;
      verdictStamp: string;
      signatureText: string;
      ownerText: string;
      ctaVerb: string;
      ctaDetail: string;
      stripHasConsultButton: boolean;
      inlineOnclickCount: number;
      inlineStyleCount: number;
    };
    wideLayoutAttr: string;
    domThemeAttr: string;
    nativeShellTheme: string;
    themeMinContrast: Record<string, number>;
    wideWindowWidthDip: number;
    intentRoundTripToast: string;
  };

  assert.equal(report.ok, true);
  assert.equal(report.origin, "https://hud.local/index.html");
  assert.equal(report.sidecarHealthy, true);
  assert.equal(report.initialCompact.ready, true);
  assert.equal(report.initialCompact.cardCount, 6);
  assert.equal(report.initialCompact.layout, "compact");
  assert.equal(report.initialCompact.initialTheme, "atlas", "Default theme on fresh startup must be Claude Design Atlas");
  assert.ok(report.initialCompact.verdictStamp.length > 0, "Atlas v3 1-second verdict stamp must render in pinned hero");
  assert.ok(report.initialCompact.signatureText.length > 0, "Atlas v3 shape-coded role signature must render in pinned hero");
  assert.equal(report.initialCompact.stripHasConsultButton, false, "Craft #2: Telemetry strip must have no consult button");
  assert.equal(report.initialCompact.inlineOnclickCount, 0, "Craft #9: Zero inline onclick attributes");
  assert.equal(report.initialCompact.inlineStyleCount, 0, "Craft #9: Zero inline style attributes");
  assert.doesNotMatch(
    `${report.initialCompact.ctaVerb} ${report.initialCompact.ctaDetail}`,
    /robo/i,
    "Primary CTA on locally owned #198572 must never leak Robo",
  );
  assert.equal(report.wideLayoutAttr, "wide");
  assert.equal(report.domThemeAttr, "cyberpunk");
  assert.equal(report.nativeShellTheme, "cyberpunk", "WPF native title bar must sync live with Cyberpunk theme");
  for (const themeId of ["atlas", "atlas-gece", "obsidian", "light", "cyberpunk"]) {
    const cr = report.themeMinContrast?.[themeId] ?? 0;
    assert.ok(
      cr >= 4.5,
      `Theme "${themeId}" failed WCAG AA contrast gate in WebView2: min ratio was ${cr} (< 4.5)`,
    );
  }
  assert.ok(report.wideWindowWidthDip >= 1000, `Expected wide studio >= 1000 DIP, got ${report.wideWindowWidthDip}`);
  assert.match(report.intentRoundTripToast, /Serbest konuşma mesajı/);
});
