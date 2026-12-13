import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSlackWrite, reviewSlack, slackReviewLines, slackWriteProblem } from "../src/review.ts";

test("isSlackWrite identifies chat.postMessage and chat.scheduleMessage only", () => {
  assert.equal(isSlackWrite("chat.postMessage"), true);
  assert.equal(isSlackWrite("chat.scheduleMessage"), true);
  assert.equal(isSlackWrite("conversations.history"), false);
  assert.equal(isSlackWrite("chat.delete"), false);
});

test("slackWriteProblem validates channel, text, thread_ts, post_at and rejects extra fields", () => {
  const now = 1_800_000_000;
  const future = now + 3600;
  assert.equal(slackWriteProblem("chat.postMessage", { channel: "C01GENERAL", text: "Hello team" }, now), undefined);
  assert.equal(slackWriteProblem("chat.postMessage", { channel: "D01ALICE", text: "Hi", thread_ts: "1700000000.000100" }, now), undefined);
  assert.equal(slackWriteProblem("chat.scheduleMessage", { channel: "C01GENERAL", text: "Later", post_at: future }, now), undefined);
  assert.equal(
    slackWriteProblem("chat.scheduleMessage", { channel: "C01GENERAL", text: "Later", thread_ts: "1700000000.000100", post_at: future }, now),
    undefined,
  );

  assert.match(slackWriteProblem("chat.postMessage", { channel: "C01GENERAL", text: "Hi", post_at: future }, now) ?? "", /post_at/);
  assert.match(slackWriteProblem("chat.postMessage", { channel: "C01GENERAL", text: "Hi", blocks: [] }, now) ?? "", /blocks/);
  assert.match(slackWriteProblem("chat.postMessage", { channel: "C01GENERAL", text: "Hi", attachments: [] }, now) ?? "", /attachments/);
  assert.match(slackWriteProblem("chat.postMessage", { channel: "bad channel!", text: "Hi" }, now) ?? "", /channel/);
  assert.match(slackWriteProblem("chat.postMessage", { channel: "C01GENERAL", text: "   " }, now) ?? "", /text/);
  assert.match(slackWriteProblem("chat.postMessage", { channel: "C01GENERAL", text: "Hi", thread_ts: "not-a-ts" }, now) ?? "", /thread_ts/);

  assert.match(slackWriteProblem("chat.scheduleMessage", { channel: "C01GENERAL", text: "Hi" }, now) ?? "", /post_at/);
  assert.match(slackWriteProblem("chat.scheduleMessage", { channel: "C01GENERAL", text: "Hi", post_at: 12.5 }, now) ?? "", /whole seconds/);
  assert.match(slackWriteProblem("chat.scheduleMessage", { channel: "C01GENERAL", text: "Hi", post_at: now }, now) ?? "", /future/);
  assert.match(slackWriteProblem("chat.scheduleMessage", { channel: "C01GENERAL", text: "Hi", post_at: now + 121 * 86400 }, now) ?? "", /120 days/);
});

test("slackReviewLines shows workspace, channel name, thread reply and escapes hidden characters", () => {
  const lines = slackReviewLines(
    "chat.postMessage",
    { channel: "C01GENERAL", text: "Hello\u202Eworld", thread_ts: "1700000000.000100" },
    "Slack workspace Acme (work · @alice)",
    { id: "C01GENERAL", name: "#general", kind: "channel" },
  );
  const joined = lines.map((l) => l.text).join("\n");
  assert.match(joined, /Send this Slack message/);
  assert.match(joined, /Acme/);
  assert.match(joined, /#general \(C01GENERAL\)/);
  assert.match(joined, /Reply in thread 1700000000\.000100/);
  assert.match(joined, /hidden or control characters/);
  assert.match(joined, /⟨U\+202E⟩/);
});

test("slackReviewLines shows schedule heading and formatted timestamp for chat.scheduleMessage", () => {
  const postAt = 1_800_000_000;
  const lines = slackReviewLines(
    "chat.scheduleMessage",
    { channel: "C01GENERAL", text: "Morning update", post_at: postAt },
    "Slack workspace Acme (work · @alice)",
    { id: "C01GENERAL", name: "#general", kind: "channel" },
  );
  const joined = lines.map((l) => l.text).join("\n");
  assert.match(joined, /Schedule this Slack message/);
  assert.match(joined, /Scheduled for: .*2027-01-15T08:00:00\.000Z/);
  assert.match(joined, /Slack sends it at that time even if Pi is closed\. To cancel it, open Slack › Scheduled messages\./);
  assert.match(joined, /Morning update/);
});

test("reviewSlack denies sends and schedules outside interactive TUI mode", async () => {
  const nonTui = { mode: "print", hasUI: false } as unknown as ExtensionContext;
  assert.equal(await reviewSlack(nonTui, "chat.postMessage", { channel: "C01GENERAL", text: "Hello" }, "Slack work"), false);
  assert.equal(await reviewSlack(nonTui, "chat.scheduleMessage", { channel: "C01GENERAL", text: "Hello", post_at: 1_900_000_000 }, "Slack work"), false);
});
