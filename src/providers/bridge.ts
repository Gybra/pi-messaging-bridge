// What whatsapp-mcp and tg-mcp have in common: the same twelve MCP tools, sends that the
// bridge only performs with a signed approval (added by pi-whatsapp or pi-tg), and
// files sent from the bridge's outbox folder.

import { MessagingError } from "../errors.ts";
import type { SendReceipt, SendRequest } from "../types/messaging.ts";
import type { Call, ToolClass } from "../types/provider.ts";

/** Permission classes of the bridges' tools; `chatArg` is the field naming a chat. */
export function bridgeToolClasses(chatArg: string): Record<string, ToolClass> {
  const read: ToolClass = { operation: "read" };
  const readChat: ToolClass = { operation: "read", conversationArg: chatArg };
  const send: ToolClass = { operation: "send", conversationArg: "recipient" };
  return {
    search_contacts: read,
    list_chats: read,
    get_direct_chat_by_contact: read,
    get_contact_chats: read,
    get_last_interaction: read,
    list_messages: readChat,
    get_chat: readChat,
    get_message_context: readChat,
    download_media: readChat,
    send_message: send,
    send_file: send,
    send_audio_message: send,
  };
}

/** Sends a text, or a file from the bridge's outbox. The bridge's approval flow shows it to the user first. */
export async function bridgeSend(call: Call, request: SendRequest, name: string): Promise<SendReceipt> {
  if (request.mode === "draft") throw unsupported(`${name} has no drafts.`);
  if (request.sendAt) throw unsupported(`${name} does not support scheduled messages.`);
  if (request.attachments !== undefined) throw unsupported(`${name} supports a single file via attachment, not attachments.`);
  if (request.replyTo) throw unsupported(`${name} replies are sent as normal messages to the chat; leave out replyTo.`);
  if (request.to?.length || request.cc?.length || request.bcc?.length || request.subject) throw unsupported(`${name} messages go to one conversationId; to, cc, bcc and subject are for email.`);
  const recipient = request.conversationId;
  if (!recipient) throw new MessagingError("invalid_request", `${name} needs conversationId: the chat to send to.`);
  if (request.attachment && request.text.trim()) {
    throw unsupported(`${name} sends a file without a caption: send the text and the file as two messages.`);
  }
  const receipt = record(
    request.attachment ? await call("send_file", { recipient, media_id: request.attachment }) : await call("send_message", { recipient, message: request.text }),
  );
  return { status: "sent", id: str(receipt.message_id) };
}

export function unsupported(message: string): MessagingError {
  return new MessagingError("unsupported", message);
}

/** Bridges page with a numeric page or an opaque cursor; the facade's cursor is always a string. */
export function pageNumber(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^[0-9]{1,6}$/.test(cursor)) throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
  return Number(cursor);
}

/** The bridge's result as an object, or a provider error when it is not one. */
export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MessagingError("provider_error", "The bridge returned an unexpected response.");
  return value as Record<string, unknown>;
}

export function records(value: unknown, key: string): Record<string, unknown>[] {
  const list = record(value)[key];
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list)) throw new MessagingError("provider_error", "The bridge returned an unexpected response.");
  return list.map(record);
}

export const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
export const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

/** A short preview of a chat's latest message, for conversation lists. */
export function preview(text: unknown): string | undefined {
  const chars = [...(typeof text === "string" ? text : "")];
  if (chars.length === 0) return undefined;
  return chars.length <= 200 ? chars.join("") : `${chars.slice(0, 200).join("")}…`;
}
