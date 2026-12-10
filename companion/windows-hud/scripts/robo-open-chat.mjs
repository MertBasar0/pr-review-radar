import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

function unavailable(message) {
  return Object.assign(new Error(message), { code: "ROBO_CHAT_OPEN_FAILED" });
}

// Each MCP connection assigns its own page IDs. Select only the identity
// returned on this connection, never a previously stored tab number.
export async function focusRoboPage(call, sessionUrl, matches) {
  function matchingPages(reply) {
    const pages = reply?.structuredContent?.pages;
    if (reply?.isError || !Array.isArray(pages)) throw unavailable("Chrome sekmeleri doğrulanamadı.");
    const matched = pages.filter(page => typeof page?.url === "string" && matches(page.url));
    if (matched.length > 1) throw unavailable("Bu Robo sohbeti birden fazla sekmede açık. Tek bir sekme açık bırakıp tekrar deneyin.");
    return matched;
  }
  const [page] = matchingPages(await call("list_pages", {}));
  let response;
  if (page) {
    if (!Number.isSafeInteger(page.id)) throw unavailable("Robo sohbetinin sekmesi doğrulanamadı.");
    response = await call("select_page", { pageId: page.id, bringToFront: true });
  } else {
    response = await call("new_page", { url: sessionUrl, background: false, timeout: 30_000 });
  }
  const [focused] = matchingPages(response);
  if (response.structuredContent.reconnected || !focused?.selected || (page && focused.id !== page.id)) {
    throw unavailable("Robo sohbetinin önde olduğu doğrulanamadı. Chrome sekmesini ve oturumu kontrol edin.");
  }
}

export async function openRoboChat({ target, entry }) {
  const entryUrl = pathToFileURL(entry);
  const require = createRequire(entryUrl);
  const { parseBrowserSessionRoute, sameBrowserSessionUrl } = await import(new URL("./config.js", entryUrl));
  if (target?.transport !== "browser" || target.agentId?.toLowerCase() !== "roboclaw" ||
      !parseBrowserSessionRoute(target.sessionUrl, target.basePath, "roboclaw")) {
    throw unavailable("Kayıtlı Robo sohbetinin adresi doğrulanamadı.");
  }
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "pr-review-radar", version: "1" });
  const args = [...target.browserMcp.args];
  for (const option of ["--autoConnect", "--experimentalStructuredContent"]) {
    if (!args.includes(option)) args.push(option);
  }
  const transport = new StdioClientTransport({ command: target.browserMcp.command, args, stderr: "ignore" });
  try {
    await client.connect(transport, { timeout: 30_000 });
    await focusRoboPage((name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 45_000 }),
      target.sessionUrl, url => sameBrowserSessionUrl(url, target.sessionUrl, target.basePath));
  } catch (err) {
    if (err.code === "ROBO_CHAT_OPEN_FAILED") throw err;
    throw unavailable("Kayıtlı Robo tarayıcısına bağlanılamadı. Sohbet adresini görüntüleyebilir veya Chrome bağlantısını kontrol edebilirsiniz.");
  } finally {
    await client.close();
  }
}
