import MarkdownIt from "markdown-it";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderDiffFence(code: string): string {
  const lines = code.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const rendered = lines
    .map((line) => {
      const esc = escapeHtml(line || " ");
      if (line.startsWith("@@")) {
        return `<div class="md-diff-line md-diff-hunk">${esc}</div>`;
      }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<div class="md-diff-line md-diff-add">${esc}</div>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<div class="md-diff-line md-diff-del">${esc}</div>`;
      }
      return `<div class="md-diff-line">${esc}</div>`;
    })
    .join("");
  return `<div class="md-diff-block" role="region" aria-label="Kod farkı (diff)">${rendered}</div>`;
}

/**
 * Lightweight, CSP-safe token highlighter emitting CSS classes only (zero inline style= attributes).
 */
function highlightCodeTokens(code: string): string {
  const tokenRe =
    /(\/\/[^\n]*|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(import|export|from|function|return|const|let|var|if|else|for|while|switch|case|break|async|await|class|interface|type|readonly|new|throw|try|catch|finally|true|false|null|undefined)\b|\b(\d+(?:\.\d+)?)\b/g;

  let out = "";
  let lastIndex = 0;
  for (const match of code.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, idx));
    }
    const [full, comment, str, kw, num] = match;
    if (comment !== undefined) {
      out += `<span class="tok-com">${escapeHtml(full)}</span>`;
    } else if (str !== undefined) {
      out += `<span class="tok-str">${escapeHtml(full)}</span>`;
    } else if (kw !== undefined) {
      out += `<span class="tok-kw">${escapeHtml(full)}</span>`;
    } else if (num !== undefined) {
      out += `<span class="tok-num">${escapeHtml(full)}</span>`;
    } else {
      out += escapeHtml(full);
    }
    lastIndex = idx + full.length;
  }
  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

const md = new MarkdownIt({
  html: false, // Hard XSS protection: raw HTML tags in agent prose are always escaped
  linkify: true,
  breaks: true,
  typographer: false,
});

// Restrict links strictly to http/https schemes
md.validateLink = (url: string): boolean => /^https?:\/\//i.test(url.trim());

// Replace inline `style="text-align:..."` on GFM table cells with CSP-safe classes!
for (const ruleName of ["th_open", "td_open"] as const) {
  md.renderer.rules[ruleName] = (tokens, idx, options, _env, self) => {
    const token = tokens[idx]!;
    if (token.attrs) {
      token.attrs = token.attrs.map(([k, v]) => {
        if (k === "style" && v.includes("center")) return ["class", "md-align-center"];
        if (k === "style" && v.includes("right")) return ["class", "md-align-right"];
        if (k === "style") return ["class", "md-align-left"];
        return [k, v];
      });
    }
    return self.renderToken(tokens, idx, options);
  };
}

// Open external links safely without navigating the WebView2 frame
md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const token = tokens[idx]!;
  token.attrSet("target", "_blank");
  token.attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx]!;
  const lang = (token.info || "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (lang === "diff" || lang === "patch") {
    return renderDiffFence(token.content);
  }
  const highlighted = highlightCodeTokens(token.content);
  return `<pre><code data-lang="${escapeHtml(lang)}">${highlighted}</code></pre>`;
};

export function renderSafeMarkdown(markdown: string): string {
  return md.render(markdown || "");
}
