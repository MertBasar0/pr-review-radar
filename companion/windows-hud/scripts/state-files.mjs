import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export async function readRecord(file) {
  try {
    return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

export async function atomicRecord(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  const handle = await fs.open(tmp, "wx");
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + "\n", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    for (let retry = 0; ; retry++) {
      try {
        await fs.rename(tmp, file);
        break;
      } catch (e) {
        if (retry >= 6 || !["EBUSY", "EACCES", "EPERM"].includes(e.code)) throw e;
        await sleep(15 * 2 ** retry);
      }
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

// Ticket order also works between a WSL worker and the native Windows launcher.
// Each participant owns one filename. Stale observations cannot delete a successor.
const host = process.platform + "/" + os.hostname();
async function readTicket(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      const data = await readRecord(file);
      return data ? { data, stat: await fs.stat(file) } : null;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      // Windows can briefly deny opens while another worker retires its ticket.
      // Only a confirmed disappearance is equivalent to no peer.
      if (process.platform !== "win32" || attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      await sleep(10 * 2 ** attempt);
    }
  }
}

export async function acquireFileLock(dir, waitMs) {
  await fs.mkdir(dir, { recursive: true });
  const id = randomUUID();
  const file = path.join(dir, id + ".json");
  const own = { host, pid: process.pid, ticket: 0 };
  async function peers() {
    const records = [];
    for (const name of await fs.readdir(dir)) {
      if (!name.endsWith(".json") || name === id + ".json") continue;
      const peer = path.join(dir, name);
      const entry = await readTicket(peer);
      if (!entry) continue;
      const { data, stat } = entry;
      if (Date.now() - stat.mtimeMs > 10 * 60_000) {
        await fs.rm(peer, { force: true });
        continue;
      }
      if (data.host === host) {
        try {
          process.kill(data.pid, 0);
        } catch (e) {
          if (e.code === "ESRCH") {
            await fs.rm(peer, { force: true });
            continue;
          }
        }
      }
      records.push({ ...data, id: name.slice(0, -5) });
    }
    return records;
  }
  const release = () => fs.rm(file, { force: true });
  await atomicRecord(file, own);
  try {
    own.ticket = Math.max(0, ...(await peers()).map((p) => p.ticket)) + 1;
    await atomicRecord(file, own);
    const end = Date.now() + waitMs;
    do {
      const other = (await peers()).find(
        (p) => !p.ticket || p.ticket < own.ticket || (p.ticket === own.ticket && p.id < id),
      );
      if (!other) {
        const beat = setInterval(
          () => fs.utimes(file, new Date(), new Date()).catch(() => {}),
          30_000,
        );
        beat.unref();
        return {
          acquired: true,
          release: async () => {
            clearInterval(beat);
            await release();
          },
        };
      }
      if (Date.now() >= end) {
        await release();
        return { acquired: false, existing: other };
      }
      await sleep(25);
    } while (true);
  } catch (e) {
    await release();
    throw e;
  }
}
