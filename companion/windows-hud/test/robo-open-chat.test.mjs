import assert from "node:assert/strict";
import test from "node:test";
import { focusRoboPage } from "../scripts/robo-open-chat.mjs";

const url = "https://team.example/chat/roboclaw/one";
const original = { id: 6, url };
const other = { id: 3, url: "https://team.example/chat/roboclaw/another" };
const pages = (...pages) => ({ structuredContent: { pages } });

function fixture(replies) {
  const calls = [];
  return { calls, focus: () => focusRoboPage(async (name, args) => {
    calls.push([name, args]);
    assert.ok(replies.length);
    return replies.shift();
  }, url, value => value === url || value === url + "-renamed") };
}

test("focuses the single matching conversation, including a recognized renamed route", async () => {
  const renamed = { ...original, url: url + "-renamed" };
  const f = fixture([pages(other, renamed), pages(other, { ...renamed, selected: true })]);
  await f.focus();
  assert.deepEqual(f.calls, [["list_pages", {}], ["select_page", { pageId: 6, bringToFront: true }]]);
});

test("a missing chat opens only the verified address in the same connected profile", async () => {
  const f = fixture([pages(other), pages(other, { ...original, selected: true })]);
  await f.focus();
  assert.deepEqual(f.calls, [["list_pages", {}], ["new_page", { url, background: false, timeout: 30_000 }]]);
});

test("duplicate matches, unreadable enumeration, or an ambiguous action cannot create a second tab", async () => {
  for (const result of [pages(original, { ...original, id: 8 }), { isError: true }, {}, pages({ url })]) {
    const f = fixture([result]);
    await assert.rejects(f.focus(), { code: "ROBO_CHAT_OPEN_FAILED" });
    assert.equal(f.calls.length, 1);
  }
  for (const response of [pages(other), pages(original), { structuredContent: { pages: [original], reconnected: true } }]) {
    const f = fixture([pages(original), response]);
    await assert.rejects(f.focus(), { code: "ROBO_CHAT_OPEN_FAILED" });
    assert.deepEqual(f.calls.map(c => c[0]), ["list_pages", "select_page"]);
  }
});
