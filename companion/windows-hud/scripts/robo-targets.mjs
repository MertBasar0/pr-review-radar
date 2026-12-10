import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { acquireFileLock, atomicRecord, readRecord } from "./state-files.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const failure = (code, message) => Object.assign(new Error(message), { code });

export function browserTargets(config) {
  return Object.entries(config.targets).filter(([id, t]) => t.transport === "browser" &&
    t.agentId.toLowerCase() === "roboclaw" && t.targetId === id && t.sessionUrl);
}

export function listedBrowserTargets(runtime) {
  return browserTargets(runtime).map(([id]) => ({ id, label: runtime.targetLabels?.[id] || id }));
}

// Even a bridge profile with an implicit mount can only vouch for its own deployment.
function deployment(target, parseRoute) {
  const route = parseRoute(target.sessionUrl, target.basePath, target.agentId);
  if (!route) return null;
  const url = new URL(target.sessionUrl);
  if (target.basePath !== undefined) return { origin: url.origin, mount: target.basePath.replace(/\/$/, "") || "/" };
  const parts = url.pathname.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] !== "chat" && parts[i] !== "dashboard") continue;
    const mount = parts.slice(0, i).join("/") || "/";
    if (parseRoute(target.sessionUrl, mount, target.agentId)?.identity === route.identity) return { origin: url.origin, mount };
  }
  return null;
}

// A named chat's DevTools diagnostic log belongs to that chat. It neither
// selects Chrome's profile nor belongs in the launch options of a new chat.
function sharedBrowserArgs({ command, args }) {
  const executable = path.win32.basename(command).toLowerCase();
  let start = 0;
  if (/^node(?:\.exe)?$/.test(executable) &&
      /(?:^|\/)chrome-devtools-mcp\/build\/src\/bin\/chrome-devtools-mcp\.js$/.test(args[0]?.replaceAll("\\", "/"))) {
    start = 1;
  } else if (/^npx(?:\.cmd|\.exe)?$/.test(executable)) {
    const index = ["-y", "--yes"].includes(args[0]) ? 1 : 0;
    if (!/^chrome-devtools-mcp(?:@[\w.^~-]+)?$/.test(args[index])) return args;
    start = index + 1;
  } else if (!/^chrome-devtools-mcp(?:\.cmd|\.exe)?$/.test(executable)) {
    return args;
  }
  const shared = args.slice(0, start);
  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    // Keep opaque/forwarded Chrome arguments literal.
    if (arg === "--" || /^--(?:chromeArg|ignoreDefaultChromeArg|chrome-arg|ignore-default-chrome-arg)$/.test(arg)) {
      return shared.concat(args.slice(i));
    }
    if (/^--(?:logFile|log-file)=.+$/.test(arg)) continue;
    if ((arg === "--logFile" || arg === "--log-file") && args[i + 1] && !args[i + 1].startsWith("-")) {
      i++;
      continue;
    }
    shared.push(arg);
  }
  return shared;
}

function resolveProfile(url, configured, parseRoute, pinnedKey) {
  if (!configured.length) throw failure("NO_ROBO_PROFILE",
    "clawhandoff’ta kayıtlı Robo tarayıcı hedefi bulunamadı. Önce Robo için çalışan bir tarayıcı hedefi yapılandırın.");
  let origin;
  try { origin = new URL(url).origin; } catch { /* Return the same actionable URL error below. */ }
  const profiles = new Map();
  const known = [];
  for (const [id, target] of configured) {
    const site = deployment(target, parseRoute);
    if (!site || site.origin !== origin) continue;
    const route = parseRoute(url, site.mount, "roboclaw");
    if (!route) continue;
    const { command, args } = target.browserMcp;
    const launchArgs = sharedBrowserArgs(target.browserMcp);
    const key = hash(JSON.stringify([site.origin, site.mount, command, launchArgs]));
    const legacyKeys = profiles.get(key)?.legacyKeys ?? new Set();
    legacyKeys.add(hash(JSON.stringify([site.origin, site.mount, command, args])));
    const profile = { key, legacyKeys, launchArgs, target, mount: site.mount, identity: route.identity };
    profiles.set(key, profile);
    if (parseRoute(target.sessionUrl, site.mount, "roboclaw")?.identity === route.identity) {
      known.push({ profile, id });
    }
  }
  if (known.length) {
    // A named session identifies its own profile even when other chats use a different Chrome.
    const destinations = known.map(({ profile }) => JSON.stringify([profile.key, profile.target.sessionUrl]));
    if (new Set(destinations).size > 1) throw failure("AMBIGUOUS_ROBO_TARGET",
      "Aynı Robo sohbeti farklı adresler veya tarayıcı profilleriyle tanımlanmış. clawhandoff hedeflerindeki yinelenen kayıtları kontrol edin.");
    return { ...known[0].profile, knownId: known[0].id };
  }
  if (!profiles.size) throw failure("INVALID_ROBO_URL",
    "Kayıtlı Robo sitesindeki sohbeti açıp adres çubuğundaki tam HTTPS bağlantısını yapıştırın (/chat/roboclaw/… veya /dashboard/roboclaw/…). Bağlantıda sorgu veya # bölümü olmamalı.");
  if (pinnedKey) {
    const pinned = [...profiles.values()].find(p => p.key === pinnedKey || p.legacyKeys.has(pinnedKey));
    if (pinned) return pinned;
  }
  if (profiles.size > 1) throw failure("AMBIGUOUS_ROBO_PROFILE",
    "Bu sohbet adresi için birden fazla tarayıcı profili tanımlı. Kayıtlı hedeflerden birini seçin veya clawhandoff tarayıcı profillerini kontrol edin.");
  return profiles.values().next().value;
}

function fromRecord(record, profile) {
  return { ...profile.target, browserMcp: { ...profile.target.browserMcp, args: profile.launchArgs },
    basePath: profile.mount, targetId: record.id, sessionUrl: record.url };
}

function labelFor(url) {
  const name = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
  const match = /^(?:(.*)-)?([0-9a-f]{32})$/i.exec(name);
  if (!match) return "Robo · " + name;
  return "Robo · " + (match[1] ? match[1] + " · " : "") + match[2].slice(0, 8);
}

function sessionId(identity) {
  return "robo-url-" + hash(identity).slice(0, 24);
}

export async function roboTargetRegistry(root, config, entry) {
  const file = path.join(root, "state", "robo-targets", hash(path.resolve(config.dataDir)) + ".json");
  const configured = browserTargets(config);
  const targets = { ...config.targets };
  const targetLabels = {};
  let parser;
  async function loadParser() {
    if (!parser) {
      const moduleUrl = new URL("./config.js", pathToFileURL(entry));
      parser = (await import(moduleUrl.href).catch(() => ({}))).parseBrowserSessionRoute;
    }
    if (typeof parser !== "function") throw failure("ROBO_URL_UNSUPPORTED",
      "Bu clawhandoff kurulumu sohbet bağlantılarını doğrulamayı desteklemiyor. Kayıtlı bir Robo hedefi seçin veya clawhandoff’u güncelleyin.");
    return parser;
  }
  function restore(record) {
    const profile = resolveProfile(record.url, configured, parser, record.profile);
    if ((record.profile !== profile.key && !profile.legacyKeys.has(record.profile)) ||
        record.id !== sessionId(profile.identity) || Object.hasOwn(config.targets, record.id) ||
        (profile.knownId && profile.target.sessionUrl !== record.url)) {
      throw failure("ROBO_PROFILE_CHANGED", "Bu sohbetin kayıtlı tarayıcı profili veya hedefi değişti. clawhandoff hedef ayarlarını kontrol edin.");
    }
    targets[record.id] = fromRecord(record, profile);
    targetLabels[record.id] = labelFor(record.url);
    return profile.key;
  }
  const saved = await readRecord(file) || [];
  if (saved.length) {
    try { await loadParser(); } catch { /* Named bridge sessions also work with older installations. */ }
    if (parser) for (const record of saved) {
      try { restore(record); } catch { /* A stale profile must not retarget a recorded handoff. */ }
    }
  }
  return { targets, targetLabels, async resolveTarget(rawUrl) {
    await loadParser();
    const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!url || url.length > 4096) throw failure("INVALID_ROBO_URL", "Adres çubuğundaki tam Robo sohbet bağlantısını yapıştırın.");
    const lock = await acquireFileLock(file + ".writers", 4000);
    if (!lock.acquired) throw failure("BUSY", "Başka bir Robo sohbeti kaydediliyor. Biraz sonra yeniden deneyin.");
    try {
      const records = await readRecord(file) || [];
      const matches = records.filter(record => {
        const route = parser(url, record.mount, "roboclaw");
        return route && parser(record.url, record.mount, "roboclaw")?.identity === route.identity;
      });
      if (matches.length > 1) throw failure("AMBIGUOUS_ROBO_TARGET", "Bu bağlantı birden fazla kayıtlı Robo sohbetiyle eşleşiyor. Hedef ayarlarını kontrol edin.");
      if (matches.length) {
        const [record] = matches;
        const key = restore(record);
        if (record.profile !== key) {
          record.profile = key;
          await atomicRecord(file, records);
        }
        return record.id;
      }
      const profile = resolveProfile(url, configured, parser);
      const id = sessionId(profile.identity);
      // The bridge serializes active browser turns by the literal sessionUrl in SQLite.
      // Reusing its configured spelling is essential when the tab has acquired a new slug.
      if (profile.knownId) return profile.knownId;
      if (Object.hasOwn(config.targets, id) || records.some(r => r.id === id)) throw failure("ROBO_TARGET_CONFLICT", "Bu sohbet için oluşturulan hedef kimliği başka bir kayıt tarafından kullanılıyor.");
      const added = { id, url, mount: profile.mount, profile: profile.key };
      await atomicRecord(file, [...records, added]);
      restore(added);
      return id;
    } finally { await lock.release(); }
  }};
}
