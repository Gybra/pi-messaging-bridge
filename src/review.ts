// The review of an outgoing Gmail email/draft or Asana comment in Pi's terminal, before the
// API or MCP call runs. Neither has a bridge that verifies approvals: this review is the only confirmation
// (architecture C1(a)), so a call is allowed only with arguments the review shows in full.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { copyToClipboard, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, Key, matchesKey, truncateToWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { DraftReview, escapeReviewText } from "./bridges/telegram/review.ts";
import { isOutboxFilename, MAX_GMAIL_ATTACHMENTS } from "./gmail/outbox.ts";
import type { KnownTask } from "./types/asana.ts";
import type { ResolvedGmailAttachment } from "./types/gmail.ts";
import type { SlackKnownChannel, SlackScheduledPreview } from "./types/slack.ts";

type GmailWrite = "send_message" | "create_draft";
type SlackWrite = "chat.postMessage" | "chat.scheduleMessage" | "chat.deleteScheduledMessage";
type ReviewLine = ConstructorParameters<typeof DraftReview>[0]["lines"][number];

const REVIEW_OVERLAY = { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-left" } } as const;
const RECIPIENTS = ["to", "cc", "bcc"] as const;
const ALLOWED = [...RECIPIENTS, "subject", "body", "threadId", "replyToMessageId", "inReplyTo", "references", "attachments"];
const GMAIL_ID = /^[0-9a-f]{8,32}$/;
const ASANA_ALLOWED = ["task_id", "text", "is_pinned"];
const ASANA_GID = /^[0-9]{1,32}$/;
const SLACK_ALLOWED = ["channel", "text", "thread_ts"];
const SLACK_SCHEDULE_ALLOWED = [...SLACK_ALLOWED, "post_at"];
const SLACK_DELETE_SCHEDULED_ALLOWED = ["channel", "scheduled_message_id"];
const SLACK_MAX_SCHEDULE_SECONDS = 120 * 24 * 60 * 60;
const SLACK_CHANNEL = /^[CGDUW][A-Z0-9]{4,32}$/;
const SLACK_TS = /^[0-9]{1,20}\.[0-9]{1,10}$/;
const SLACK_SCHEDULED_ID = /^[A-Za-z0-9_-]{4,64}$/;
// A plain address: anything that could add a header, a display name or a second address is refused.
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:".]+(\.[^\s@<>()[\]\\,;:".]+)+$/;
const MAX_RECIPIENTS = 100;

export const isGmailWrite = (tool: string): tool is GmailWrite => tool === "send_message" || tool === "create_draft";
export const isAsanaWrite = (tool: string): tool is "add_comment" => tool === "add_comment";
export const isSlackWrite = (tool: string): tool is SlackWrite =>
  tool === "chat.postMessage" || tool === "chat.scheduleMessage" || tool === "chat.deleteScheduledMessage";

// Shared across Gmail and Asana so two interactive reviews never open on top of each other (T14).
let pendingReviews: Promise<unknown> = Promise.resolve();

/** Runs one interactive review at a time across every review-based provider. */
export function enqueueReview(run: () => Promise<boolean>): Promise<boolean> {
  const review = pendingReviews.then(run);
  pendingReviews = review.catch(() => undefined);
  return review;
}

const formatRejectedKeys = (keys: string[]) =>
  keys.slice(0, 5).map((k) => escapeReviewText(k.replace(/[\t\n]/g, " ")).text.slice(0, 40)).join(", ") + (keys.length > 5 ? ", …" : "");

/** Why a Gmail write cannot be reviewed as given, or undefined. */
export function gmailWriteProblem(tool: GmailWrite, input: Record<string, unknown>): string | undefined {
  const extra = Object.keys(input).filter((key) => !ALLOWED.includes(key));
  const nothing = tool === "send_message" ? "Nothing was sent." : "No draft was saved.";
  if (extra.length) {
    return `pi-messaging-bridge reviews only plain-text Gmail messages (with optional outbox attachments), so ${formatRejectedKeys(extra)} is not allowed (HTML, signatures and sending existing drafts are not supported). ${nothing}`;
  }
  if (input.threadId !== undefined && (typeof input.threadId !== "string" || !GMAIL_ID.test(input.threadId))) {
    return `threadId must be a Gmail thread id. ${nothing}`;
  }
  if (input.replyToMessageId !== undefined && (typeof input.replyToMessageId !== "string" || !GMAIL_ID.test(input.replyToMessageId))) {
    return `replyToMessageId must be a Gmail message id. ${nothing}`;
  }
  for (const header of ["inReplyTo", "references"] as const) {
    const val = input[header];
    if (val !== undefined && (typeof val !== "string" || val.length > 2000 || escapeReviewText(val).hidden > 0 || /[\t\n]/.test(val))) {
      return `${header} must be one line of text without control characters. ${nothing}`;
    }
  }
  for (const field of RECIPIENTS) {
    const value = input[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > MAX_RECIPIENTS || !value.every((v) => typeof v === "string" && EMAIL.test(v))) {
      return `${field} must be a list of plain email addresses (name@example.com). ${nothing}`;
    }
  }
  if (!Array.isArray(input.to) || input.to.length === 0) return `to must name at least one recipient. ${nothing}`;
  if (typeof input.body !== "string" || input.body.trim() === "") return `body must be the plain text of the email. ${nothing}`;
  // A subject is one header line: a line break or control character could pass for another review row.
  if (input.subject !== undefined && (typeof input.subject !== "string" || input.subject.length > 500 || escapeReviewText(input.subject).hidden > 0 || /[\t\n]/.test(input.subject))) {
    return `subject must be one line of text without control characters. ${nothing}`;
  }
  if (input.attachments !== undefined) {
    if (
      !Array.isArray(input.attachments) ||
      input.attachments.length === 0 ||
      input.attachments.length > MAX_GMAIL_ATTACHMENTS ||
      !input.attachments.every((name) => typeof name === "string" && isOutboxFilename(name))
    ) {
      return `attachments must be a non-empty list of up to ${MAX_GMAIL_ATTACHMENTS} plain file names from the Gmail outbox. ${nothing}`;
    }
  }
  return undefined;
}

const INLINE_TEXT_LIMIT = 4096;
type GmailAttachmentPreview = { inline?: string; path?: string; cleanup: () => Promise<void> };

function safePreviewName(name: string): string {
  const cleaned = Array.from(basename(name.replaceAll("\\", "/")))
    .filter((ch) => escapeReviewText(ch).hidden === 0 && !/[/\\:*?"<>|]/.test(ch))
    .slice(0, 100)
    .join("")
    .trim();
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "attachment" : cleaned;
}

/** Small valid UTF-8 plain-text attachments are shown inline; anything else is written to a private 0600 copy. */
async function prepareGmailPreview(att: ResolvedGmailAttachment): Promise<GmailAttachmentPreview> {
  if (att.mime === "text/plain" && att.bytes.length <= INLINE_TEXT_LIMIT) {
    try {
      return { inline: new TextDecoder("utf-8", { fatal: true }).decode(att.bytes), cleanup: async () => {} };
    } catch {
      // Not valid UTF-8: fall back to private file preview.
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "pi-gmail-"));
  const filePath = join(dir, safePreviewName(att.name));
  try {
    await writeFile(filePath, att.bytes, { mode: 0o600, flag: "wx" });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { path: filePath, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** What the review shows, every value escaped. */
export function gmailReviewLines(
  tool: GmailWrite,
  input: Record<string, unknown>,
  from: string,
  attachments?: readonly ResolvedGmailAttachment[],
  previews?: readonly (Pick<GmailAttachmentPreview, "inline" | "path"> | undefined)[],
): ReviewLine[] {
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
  if (typeof input.threadId === "string" || typeof input.replyToMessageId === "string") {
    const parts = [
      typeof input.threadId === "string" ? `thread ${shown(input.threadId)}` : undefined,
      typeof input.replyToMessageId === "string" ? `message ${shown(input.replyToMessageId)}` : undefined,
    ].filter(Boolean);
    lines.push({ text: `Reply in ${parts.join(" · ")}`, tone: "muted" });
  }
  if (attachments?.length) {
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i];
      const preview = previews?.[i];
      lines.push({ text: `Attachment: ${shown(att.name)} · ${shown(att.mime)} · ${formatSize(att.size)}` });
      lines.push({ text: `SHA-256: ${att.sha256}`, tone: "muted" });
      if (preview?.path) {
        lines.push({ text: `Open and check this exact copy before approving: ${shown(preview.path)}`, tone: "warning" });
      } else if (preview?.inline !== undefined) {
        const content = shown(preview.inline);
        lines.push({ text: "Attachment content:", tone: "muted" });
        for (const line of content.split("\n")) lines.push({ text: line, quoted: true });
      }
    }
  }
  const body = shown(String(input.body));
  if (hidden > 0) lines.push({ text: `⚠ Contains ${hidden} hidden or control characters, shown as ⟨U+…⟩. Check them before approving.`, tone: "warning" });
  lines.push({ text: "" }, { text: "Message:", tone: "muted" });
  for (const line of body.split("\n")) lines.push({ text: line, quoted: true });
  return lines;
}

type CopyAction = { label: string; text: string; write?: (text: string) => Promise<void> };

function showReview(
  ctx: ExtensionContext,
  lines: ReviewLine[],
  title: string,
  approveLabel: string,
  signal?: AbortSignal,
  copy?: CopyAction,
): Promise<boolean> {
  if (ctx.mode !== "tui" || !ctx.hasUI || signal?.aborted) return Promise.resolve(false);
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
    const inner = new DraftReview({
      lines,
      theme,
      title,
      approveLabel,
      rows: () => (copy ? Math.max(1, tui.terminal.rows - 1) : tui.terminal.rows),
      finish,
      requestRender: () => tui.requestRender(),
      dispose: () => signal?.removeEventListener("abort", onAbort),
    });
    if (!copy) return inner;
    let status: { tone: "muted" | "success" | "warning"; text: string } = {
      tone: "muted",
      text: `Press c to copy ${copy.label}`,
    };
    let disposed = false;
    return {
      render: (width: number) => [...inner.render(width), truncateToWidth(theme.fg(status.tone, status.text), width)],
      handleInput: (data: string) => {
        if ((decodePrintableKey(data) ?? data).toLowerCase() === "c") {
          void (copy.write ?? copyToClipboard)(copy.text).then(
            () => {
              if (disposed) return;
              status = { tone: "success", text: `✓ Copied ${copy.label} to clipboard` };
              tui.requestRender();
            },
            (err: unknown) => {
              if (disposed) return;
              const reason = err instanceof Error && err.message ? `: ${err.message}` : "";
              status = { tone: "warning", text: `Could not copy ${copy.label}${reason}` };
              tui.requestRender();
            },
          );
          return;
        }
        inner.handleInput(data);
      },
      handleMouse: (event: TuiMouseEvent) => inner.handleMouse(event),
      invalidate: () => inner.invalidate(),
      dispose: () => {
        disposed = true;
        inner.dispose();
      },
    };
  }, REVIEW_OVERLAY);
}

/** Shows the exact email and resolves true only when the user approves it; an abort closes it. */
export async function reviewGmail(
  ctx: ExtensionContext,
  tool: GmailWrite,
  input: Record<string, unknown>,
  from: string,
  signal?: AbortSignal,
  attachments?: readonly ResolvedGmailAttachment[],
): Promise<boolean> {
  const sending = tool === "send_message";
  const previews: GmailAttachmentPreview[] = [];
  try {
    if (attachments?.length) {
      for (const att of attachments) previews.push(await prepareGmailPreview(att));
    }
    return await showReview(
      ctx,
      gmailReviewLines(tool, input, from, attachments, previews),
      sending ? "Review outgoing Gmail email" : "Review Gmail draft",
      sending ? "Approve and send" : "Approve and save draft",
      signal,
    );
  } finally {
    await Promise.all(previews.map((p) => p.cleanup().catch(() => {})));
  }
}

/** Why an Asana comment cannot be reviewed as given, or undefined. */
export function asanaWriteProblem(input: Record<string, unknown>): string | undefined {
  const extra = Object.keys(input).filter((key) => !ASANA_ALLOWED.includes(key));
  if (extra.length) {
    return `pi-messaging-bridge reviews only plain-text Asana comments, so ${formatRejectedKeys(extra)} is not allowed (html_text and extra fields are not supported). Nothing was posted.`;
  }
  if (typeof input.task_id !== "string" || !ASANA_GID.test(input.task_id)) {
    return "task_id must be an Asana task GID (digits only). Nothing was posted.";
  }
  if (typeof input.text !== "string" || input.text.trim() === "") {
    return "text must be the plain text of the comment. Nothing was posted.";
  }
  if (input.is_pinned !== undefined && typeof input.is_pinned !== "boolean") {
    return "is_pinned must be true or false. Nothing was posted.";
  }
  return undefined;
}

/** What the Asana comment review shows, every value escaped. */
export function asanaReviewLines(input: Record<string, unknown>, from: string, task?: KnownTask): ReviewLine[] {
  let hidden = 0;
  const shown = (value: string) => {
    const escaped = escapeReviewText(value);
    hidden += escaped.hidden;
    return escaped.text;
  };
  const oneLine = (value: string) => shown(value.replace(/\s+/g, " "));
  const taskId = String(input.task_id);
  const lines: ReviewLine[] = [
    { text: "Post this comment on Asana", tone: "title" },
    { text: `From your ${oneLine(from)}`, tone: "muted" },
    { text: task ? `Task: ${oneLine(task.name)} (${shown(taskId)})` : `Task ID: ${shown(taskId)}` },
  ];
  if (task?.projects.length) lines.push({ text: `Projects: ${task.projects.map(oneLine).join(", ")}` });
  if (!task) lines.push({ text: "Task name was not loaded in this session: verify the Task ID before approving.", tone: "muted" });
  if (input.is_pinned === true) lines.push({ text: "Pinned: yes (stays at the top of the task)" });
  const body = shown(String(input.text));
  if (hidden > 0) lines.push({ text: `⚠ Contains ${hidden} hidden or control characters, shown as ⟨U+…⟩. Check them before approving.`, tone: "warning" });
  lines.push({ text: "" }, { text: "Comment:", tone: "muted" });
  for (const line of body.split("\n")) lines.push({ text: line, quoted: true });
  return lines;
}

/** Shows the exact Asana comment and resolves true only when the user approves it; an abort closes it. */
export async function reviewAsana(ctx: ExtensionContext, input: Record<string, unknown>, from: string, task?: KnownTask, signal?: AbortSignal): Promise<boolean> {
  return showReview(ctx, asanaReviewLines(input, from, task), "Review outgoing Asana comment", "Approve and comment", signal);
}

function formatScheduledTime(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${local} ${tz} (${date.toISOString()})`;
}

/** Why a Slack post_at timestamp is outside Slack's scheduling window, or undefined. */
export function slackScheduleProblem(postAt: unknown, nowSeconds = Math.floor(Date.now() / 1000)): string | undefined {
  if (typeof postAt !== "number" || !Number.isSafeInteger(postAt)) {
    return "post_at must be a Unix timestamp in whole seconds. Nothing was scheduled.";
  }
  if (postAt <= nowSeconds) {
    return "post_at must be in the future. Nothing was scheduled.";
  }
  if (postAt > nowSeconds + SLACK_MAX_SCHEDULE_SECONDS) {
    return "post_at must be within 120 days from now. Nothing was scheduled.";
  }
  return undefined;
}

/** Why a Slack message cannot be reviewed as given, or undefined. */
export function slackWriteProblem(tool: SlackWrite, input: Record<string, unknown>, nowSeconds = Math.floor(Date.now() / 1000)): string | undefined {
  const scheduling = tool === "chat.scheduleMessage";
  const cancelling = tool === "chat.deleteScheduledMessage";
  const tail = cancelling ? "Nothing was cancelled." : scheduling ? "Nothing was scheduled." : "Nothing was sent.";
  const allowed = cancelling ? SLACK_DELETE_SCHEDULED_ALLOWED : scheduling ? SLACK_SCHEDULE_ALLOWED : SLACK_ALLOWED;
  const extra = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extra.length) {
    return cancelling
      ? `pi-messaging-bridge cancels scheduled Slack messages with only channel and scheduled_message_id, so ${formatRejectedKeys(extra)} is not allowed. ${tail}`
      : `pi-messaging-bridge reviews only plain-text Slack messages, so ${formatRejectedKeys(extra)} is not allowed (blocks, attachments and extra fields are not supported). ${tail}`;
  }
  if (typeof input.channel !== "string" || !SLACK_CHANNEL.test(input.channel)) {
    return `channel must be a Slack channel or DM ID (for example C01234567 or D01234567). ${tail}`;
  }
  if (cancelling) {
    if (typeof input.scheduled_message_id !== "string" || !SLACK_SCHEDULED_ID.test(input.scheduled_message_id)) {
      return "scheduled_message_id must be a valid Slack scheduled message ID (for example Q0123456789). Nothing was cancelled.";
    }
    return undefined;
  }
  if (typeof input.text !== "string" || input.text.trim() === "") {
    return `text must be the plain text of the Slack message. ${tail}`;
  }
  if (input.thread_ts !== undefined && (typeof input.thread_ts !== "string" || !SLACK_TS.test(input.thread_ts))) {
    return `thread_ts must be a Slack message timestamp (for example 1700000000.000100). ${tail}`;
  }
  if (scheduling) {
    return slackScheduleProblem(input.post_at, nowSeconds);
  }
  return undefined;
}

/** What the Slack message review shows, every value escaped. */
export function slackReviewLines(
  tool: SlackWrite,
  input: Record<string, unknown>,
  from: string,
  channel?: SlackKnownChannel,
  scheduled?: SlackScheduledPreview,
): ReviewLine[] {
  let hidden = 0;
  const shown = (value: string) => {
    const escaped = escapeReviewText(value);
    hidden += escaped.hidden;
    return escaped.text;
  };
  const oneLine = (value: string) => shown(value.replace(/\s+/g, " "));
  const channelId = String(input.channel);
  const scheduling = tool === "chat.scheduleMessage";
  const cancelling = tool === "chat.deleteScheduledMessage";
  const heading = cancelling ? "Cancel this scheduled Slack message" : scheduling ? "Schedule this Slack message" : "Send this Slack message";
  const lines: ReviewLine[] = [
    { text: heading, tone: "title" },
    { text: `From your ${oneLine(from)}`, tone: "muted" },
    { text: channel ? `To: ${oneLine(channel.name)} (${shown(channelId)})` : `To channel ID: ${shown(channelId)}` },
  ];
  if (!channel) lines.push({ text: "Channel name was not loaded in this session: verify the Channel ID before approving.", tone: "muted" });
  if (cancelling) {
    lines.push({ text: `Scheduled message ID: ${shown(String(input.scheduled_message_id))}`, tone: "muted" });
    if (scheduled && Number.isSafeInteger(scheduled.postAt)) {
      lines.push({ text: `Scheduled for: ${formatScheduledTime(scheduled.postAt)}` });
    }
  } else if (scheduling && typeof input.post_at === "number" && Number.isSafeInteger(input.post_at)) {
    lines.push(
      { text: `Scheduled for: ${formatScheduledTime(input.post_at)}` },
      { text: "Slack sends it at that time even if Pi is closed. Slack's app UI does not list API-scheduled messages; to view or cancel it, ask Pi.", tone: "muted" },
    );
  }
  if (!cancelling && typeof input.thread_ts === "string") lines.push({ text: `Reply in thread ${shown(input.thread_ts)}`, tone: "muted" });
  const body = shown(cancelling ? (scheduled?.text ?? "") : String(input.text));
  if (hidden > 0) lines.push({ text: `⚠ Contains ${hidden} hidden or control characters, shown as ⟨U+…⟩. Check them before approving.`, tone: "warning" });
  lines.push({ text: "" }, { text: "Message:", tone: "muted" });
  for (const line of body.split("\n")) lines.push({ text: line, quoted: true });
  return lines;
}

/** Shows the exact Slack message and resolves true only when the user approves it; an abort closes it. */
export async function reviewSlack(
  ctx: ExtensionContext,
  tool: SlackWrite,
  input: Record<string, unknown>,
  from: string,
  channel?: SlackKnownChannel,
  signal?: AbortSignal,
  scheduled?: SlackScheduledPreview,
): Promise<boolean> {
  const scheduling = tool === "chat.scheduleMessage";
  const cancelling = tool === "chat.deleteScheduledMessage";
  const title = cancelling ? "Review Slack scheduled message cancellation" : scheduling ? "Review scheduled Slack message" : "Review outgoing Slack message";
  const approveLabel = cancelling ? "Approve and cancel" : scheduling ? "Approve and schedule" : "Approve and send";
  return showReview(ctx, slackReviewLines(tool, input, from, channel, scheduled), title, approveLabel, signal);
}

const MAX_SECRET_INPUT = 256;
const isPrintable = (data: string) => data.length > 0 && !/[\p{Cc}]/u.test(data);

/** Masked TUI input for secrets: shows only bullets so pasted credentials never appear on screen. */
export class SecretPrompt implements Component {
  value = "";
  private readonly title: string;
  private readonly prompt: string;
  private readonly theme: Pick<Theme, "fg" | "bold">;
  private readonly finish: (value: string | undefined) => void;
  private readonly requestRender: () => void;

  constructor(options: { title: string; prompt: string; theme: Pick<Theme, "fg" | "bold">; finish: (value: string | undefined) => void; requestRender: () => void }) {
    this.title = options.title;
    this.prompt = options.prompt;
    this.theme = options.theme;
    this.finish = options.finish;
    this.requestRender = options.requestRender;
  }

  render(width: number): string[] {
    const t = this.theme;
    const w = Math.max(width, 10);
    const body = [
      ...wrapTextWithAnsi(this.prompt, w),
      `> ${"•".repeat([...this.value].length)}█`,
      t.fg("muted", "Hidden while typing · Enter to continue · Esc to cancel"),
    ];
    return [t.fg("accent", t.bold(this.title)), ...body].map((line) => truncateToWidth(line, width));
  }

  handleInput(data: string): void {
    // Strip bracketed-paste markers (\x1b[200~ ... \x1b[201~) so pasted secrets work seamlessly.
    const clean = data.replace(/\x1b\[20[01]~/g, "");
    if (matchesKey(clean, Key.escape) || matchesKey(clean, Key.ctrl("c"))) return this.finish(undefined);
    if (matchesKey(clean, Key.enter)) return this.finish(this.value);
    if (matchesKey(clean, Key.backspace)) {
      const chars = [...this.value];
      chars.pop();
      this.value = chars.join("");
      return this.requestRender();
    }
    const decoded = decodePrintableKey(clean);
    const text = decoded ?? clean.replace(/[\r\n]/g, "");
    if (!isPrintable(text)) return;
    const chars = [...this.value, ...text].slice(0, MAX_SECRET_INPUT);
    this.value = chars.join("");
    this.requestRender();
  }

  invalidate(): void {}
}

/** Prompts for a secret in Pi's TUI without displaying it in plaintext. */
export function promptSecret(ctx: ExtensionContext, title: string, prompt: string): Promise<string | undefined> {
  if (ctx.mode !== "tui" || !ctx.hasUI) return Promise.resolve(undefined);
  return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    let finished = false;
    const finish = (value: string | undefined) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    return new SecretPrompt({ title, prompt, theme, finish, requestRender: () => tui.requestRender() });
  }, REVIEW_OVERLAY);
}

/** Long setup instructions (such as a JSON manifest) in the scrollable review screen. */
export const confirmScrollable = (ctx: ExtensionContext, title: string, body: string, copy?: CopyAction): Promise<boolean> =>
  showReview(ctx, body.split("\n").map((text) => ({ text })), title, "Continue", ctx.signal, copy);
