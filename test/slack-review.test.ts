import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSlackWrite, reviewSlack, slackReviewLines, slackWriteProblem } from "../src/review.ts";

test("isSlackWrite identifies chat.postMessage only", () => {
  assert.equal(isSlackWrite("chat.postMessage"), true);
  assert.equal(isSlackWrite("conversations.history"), false);
  assert.equal(isSlackWrite("chat.delete"), false);
});

test("slackWriteProblem validates channel, text, thread_ts and rejects extra fields", () => {
  assert.equal(slackWriteProblem({ channel: "C01GENERAL", text: "Hello team" }), undefined);
  assert.equal(slackWriteProblem({ channel: "D01ALICE", text: "Hi", thread_ts: "1700000000.000100" }), undefined);

  assert.match(slackWriteProblem({ channel: "C01GENERAL", text: "Hi", blocks: [] }) ?? "", /blocks/);
  assert.match(slackWriteProblem({ channel: "C01GENERAL", text: "Hi", attachments: [] }) ?? "", /attachments/);
  assert.match(slackWriteProblem({ channel: "bad channel!", text: "Hi" }) ?? "", /channel/);
  assert.match(slackWriteProblem({ channel: "C01GENERAL", text: "   " }) ?? "", /text/);
  assert.match(slackWriteProblem({ channel: "C01GENERAL", text: "Hi", thread_ts: "not-a-ts" }) ?? "", /thread_ts/);
});

test("slackReviewLines shows workspace, channel name, thread reply and escapes hidden characters", () => {
  const lines = slackReviewLines(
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

test("reviewSlack denies sends outside interactive TUI mode", async () => {
  const nonTui = { mode: "print", hasUI: false } as unknown as ExtensionContext;
  const approved = await reviewSlack(nonTui, { channel: "C01GENERAL", text: "Hello" }, "Slack work");
  assert.equal(approved, false);
});
