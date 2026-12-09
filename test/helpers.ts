import type { Call, Provider } from "../src/types/provider.ts";
import type { SaveHooks } from "../src/types/bridges.ts";
import type { AccountSettings } from "../src/types/config.ts";

/** Simulates saveConfig's locked beforeCommit / commit / rollback / afterCommit lifecycle for mock saves. */
export async function runSaveHooks(hooks: SaveHooks | undefined, commit: () => Promise<void> | void): Promise<void> {
  let beforeRan = false;
  if (hooks?.beforeCommit) {
    await hooks.beforeCommit();
    beforeRan = true;
  }
  try {
    await commit();
  } catch (error) {
    if (beforeRan && hooks?.rollback) await hooks.rollback();
    throw error;
  }
  if (hooks?.afterCommit) await hooks.afterCommit();
}

/** A bridge-like provider with fictional data, mapping three raw tools. */
export const fakeProvider: Provider = {
  id: "whatsapp",
  server: (account) => (account === "default" ? "whatsapp" : `whatsapp-${account}`),
  approval: "bridge",
  toolClasses: {
    list_chats: { operation: "read" },
    list_messages: { operation: "read", conversationArg: "chat_jid" },
    send_message: { operation: "send", conversationArg: "recipient" },
  },
  async listConversations(call: Call) {
    const result = (await call("list_chats", {})) as { chats: { jid: string; name: string }[] };
    return { items: result.chats.map((c) => ({ id: c.jid, kind: "direct" as const, name: c.name })), source: "cache" as const };
  },
  async getMessages(call: Call, query) {
    const result = (await call("list_messages", { chat_jid: query.conversationId })) as { messages: { id: string; content: string }[] };
    return {
      items: result.messages.map((m) => ({ conversationId: query.conversationId, id: m.id, from: { id: "x" }, text: m.content, sentAt: "2026-12-08T10:00:00Z", outgoing: false, attachments: [] })),
      source: "cache" as const,
    };
  },
  async send(call: Call, request) {
    await call("send_message", { recipient: request.conversationId, message: request.text });
    return { status: "sent" as const };
  },
};

/** An Asana-like provider with several accounts and review-based sends. */
export const reviewProvider: Provider = {
  id: "asana",
  server: (account) => `asana-${account}`,
  approval: "review",
  toolClasses: { post: { operation: "send" } },
};

export const settings = (overrides: Partial<AccountSettings> = {}): AccountSettings => ({ permissions: ["read"], ...overrides });
