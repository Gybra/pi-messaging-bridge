// The review of an outgoing Gmail email or draft in Pi's terminal, before the MCP call runs.
// Gmail has no bridge that verifies approvals: this review is the only confirmation
// (architecture C1(a)), so a call is allowed only with arguments the review shows in full.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DraftReview, escapeReviewText } from "./bridges/telegram/review.ts";
import type { Message } from "./types/messaging.ts";

type GmailWrite = "send_message" | "create_draft";
type ReviewLine = ConstructorParameters<typeof DraftReview>[0]["lines"][number];

const REVIEW_OVERLAY = { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-left" } } as const;
const RECIPIENTS = ["to", "cc", "bcc"] as const;
const ALLOWED: Record<GmailWrite, string[]> = {
  send_message: [...RECIPIENTS, "subject", "body", "replyToMessageId", "replyThreadId"],
  create_draft: [...RECIPIENTS, "subject", "body", "replyToMessageId"],
};
// A plain address: anything that could add a header, a display name or a second address is refused.
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:".]+(\.[^\s@<>()[\]\\,;:".]+)+$/;
const GMAIL_ID = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_RECIPIENTS = 100;

export const isGmailWrite = (tool: string): tool is GmailWrite => tool === "send_message" || tool === "create_draft";

/** Why a Gmail write cannot be reviewed as given, or undefined. */
export function gmailWriteProblem(tool: GmailWrite, input: Record<string, unknown>): string | undefined {
  const extra = Object.keys(input).filter((key) => !ALLOWED[tool].includes(key));
  if (extra.length) {
    return `pi-messaging-bridge reviews only plain-text Gmail messages, so ${extra.join(", ")} is not allowed (HTML, attachments, signatures and sending existing drafts are not supported). Nothing was sent.`;
  }
  for (const field of RECIPIENTS) {
    const value = input[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > MAX_RECIPIENTS || !value.every((v) => typeof v === "string" && EMAIL.test(v))) {
      return `${field} must be a list of plain email addresses (name@example.com). Nothing was sent.`;
    }
  }
  if (!Array.isArray(input.to) || input.to.length === 0) return "to must name at least one recipient, also for a reply. Nothing was sent.";
  if (typeof input.body !== "string" || input.body.trim() === "") return "body must be the plain text of the email. Nothing was sent.";
  // A subject is one header line: a line break or control character could pass for another review row.
  if (input.subject !== undefined && (typeof input.subject !== "string" || input.subject.length > 500 || escapeReviewText(input.subject).hidden > 0 || /[\t\n]/.test(input.subject))) {
    return "subject must be one line of text without control characters. Nothing was sent.";
  }
  for (const field of ["replyToMessageId", "replyThreadId"]) {
    if (input[field] !== undefined && (typeof input[field] !== "string" || !GMAIL_ID.test(input[field]))) return `${field} must be a Gmail ID. Nothing was sent.`;
  }
  return undefined;
}

/** What the review shows, every value escaped; `original` is the message a reply answers. */
export function gmailReviewLines(tool: GmailWrite, input: Record<string, unknown>, from: string, original?: Message): ReviewLine[] {
  let hidden = 0;
  const shown = (value: string) => {
    const escaped = escapeReviewText(value);
    hidden += escaped.hidden;
    return escaped.text;
  };
  const oneLine = (value: string) => shown(value.replace(/\s+/g, " "));
  const list = (value: unknown) => (value as string[]).map(shown).join(", ");
  const lines: ReviewLine[] = [
    { text: tool === "send_message" ? "Send this email" : "Save this email as a Gmail draft (it is not sent)", tone: "title" },
    { text: `From your ${oneLine(from)}`, tone: "muted" },
    { text: `To: ${list(input.to)}` },
  ];
  if (Array.isArray(input.cc) && input.cc.length) lines.push({ text: `Cc: ${list(input.cc)}` });
  if (Array.isArray(input.bcc) && input.bcc.length) lines.push({ text: `Bcc (hidden from the other recipients): ${list(input.bcc)}` });
  lines.push({ text: `Subject: ${typeof input.subject === "string" && input.subject !== "" ? shown(input.subject) : "(none)"}` });
  if (typeof input.replyThreadId === "string") lines.push({ text: `In thread ${input.replyThreadId}`, tone: "muted" });
  const body = shown(String(input.body));
  const quoted = original && shown(original.text);
  if (hidden > 0) lines.push({ text: `⚠ Contains ${hidden} hidden or control characters, shown as ⟨U+…⟩. Check them before approving.`, tone: "warning" });
  lines.push({ text: "" }, { text: "Message:", tone: "muted" });
  for (const line of body.split("\n")) lines.push({ text: line, quoted: true });
  if (original && quoted !== undefined) {
    const sender = original.from.email ?? original.from.id;
    lines.push(
      { text: "" },
      { text: `In reply to message ${input.replyToMessageId}, which Gmail may quote below your text, so the recipients above can read it:`, tone: "warning" },
      { text: `From ${oneLine(original.from.name ? `${original.from.name} <${sender}>` : sender)} · ${oneLine(original.sentAt)}`, tone: "muted" },
      { text: `Subject: ${oneLine(original.subject ?? "(none)")}`, tone: "muted" },
    );
    for (const line of quoted.split("\n")) lines.push({ text: line, quoted: true });
  }
  return lines;
}

/** Shows the exact email and resolves true only when the user approves it; an abort closes it. */
export async function reviewGmail(ctx: ExtensionContext, tool: GmailWrite, input: Record<string, unknown>, from: string, original?: Message, signal?: AbortSignal): Promise<boolean> {
  if (ctx.mode !== "tui" || !ctx.hasUI || signal?.aborted) return false;
  const lines = gmailReviewLines(tool, input, from, original);
  const sending = tool === "send_message";
  return ctx.ui.custom<boolean>((tui, theme, _keybindings, done) => {
    let finished = false;
    const finish = (approved: boolean) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      done(approved);
    };
    const onAbort = () => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    return new DraftReview({
      lines,
      theme,
      title: sending ? "Review outgoing Gmail email" : "Review Gmail draft",
      approveLabel: sending ? "Approve and send" : "Approve and save draft",
      rows: () => tui.terminal.rows,
      finish,
      requestRender: () => tui.requestRender(),
      dispose: () => signal?.removeEventListener("abort", onAbort),
    });
  }, REVIEW_OVERLAY);
}
