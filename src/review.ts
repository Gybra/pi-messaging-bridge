// The review of an outgoing Gmail email/draft or Asana comment in Pi's terminal, before the
// API or MCP call runs. Neither has a bridge that verifies approvals: this review is the only confirmation
// (architecture C1(a)), so a call is allowed only with arguments the review shows in full.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  decodePrintableKey,
  Key,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { DraftReview, escapeReviewText } from "./bridges/telegram/review.ts";
import type { KnownTask } from "./types/asana.ts";
import type { SlackKnownChannel } from "./types/slack.ts";

type GmailWrite = "send_message" | "create_draft";
type ReviewLine = ConstructorParameters<typeof DraftReview>[0]["lines"][number];

const REVIEW_OVERLAY = { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-left" } } as const;
const RECIPIENTS = ["to", "cc", "bcc"] as const;
const ALLOWED = [...RECIPIENTS, "subject", "body", "threadId", "replyToMessageId", "inReplyTo", "references"];
const GMAIL_ID = /^[0-9a-f]{8,32}$/;
const ASANA_ALLOWED = ["task_id", "text", "is_pinned"];
const ASANA_GID = /^[0-9]{1,32}$/;
const SLACK_ALLOWED = ["channel", "text", "thread_ts"];
const SLACK_CHANNEL = /^[CGDUW][A-Z0-9]{4,32}$/;
const SLACK_TS = /^[0-9]{1,20}\.[0-9]{1,10}$/;
// A plain address: anything that could add a header, a display name or a second address is refused.
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:".]+(\.[^\s@<>()[\]\\,;:".]+)+$/;
const MAX_RECIPIENTS = 100;

export const isGmailWrite = (tool: string): tool is GmailWrite => tool === "send_message" || tool === "create_draft";
export const isAsanaWrite = (tool: string): tool is "add_comment" => tool === "add_comment";
export const isSlackWrite = (tool: string): tool is "chat.postMessage" => tool === "chat.postMessage";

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
    return `pi-messaging-bridge reviews only plain-text Gmail messages, so ${formatRejectedKeys(extra)} is not allowed (HTML, attachments, signatures and sending existing drafts are not supported). ${nothing}`;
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
  return undefined;
}

/** What the review shows, every value escaped. */
export function gmailReviewLines(tool: GmailWrite, input: Record<string, unknown>, from: string): ReviewLine[] {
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
  const body = shown(String(input.body));
  if (hidden > 0) lines.push({ text: `⚠ Contains ${hidden} hidden or control characters, shown as ⟨U+…⟩. Check them before approving.`, tone: "warning" });
  lines.push({ text: "" }, { text: "Message:", tone: "muted" });
  for (const line of body.split("\n")) lines.push({ text: line, quoted: true });
  return lines;
}

function showReview(ctx: ExtensionContext, lines: ReviewLine[], title: string, approveLabel: string, signal?: AbortSignal): Promise<boolean> {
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
    return new DraftReview({
      lines,
      theme,
      title,
      approveLabel,
      rows: () => tui.terminal.rows,
      finish,
      requestRender: () => tui.requestRender(),
      dispose: () => signal?.removeEventListener("abort", onAbort),
    });
  }, REVIEW_OVERLAY);
}

/** Shows the exact email and resolves true only when the user approves it; an abort closes it. */
export async function reviewGmail(ctx: ExtensionContext, tool: GmailWrite, input: Record<string, unknown>, from: string, signal?: AbortSignal): Promise<boolean> {
  const sending = tool === "send_message";
  return showReview(
    ctx,
    gmailReviewLines(tool, input, from),
    sending ? "Review outgoing Gmail email" : "Review Gmail draft",
    sending ? "Approve and send" : "Approve and save draft",
    signal,
  );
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

/** Why a Slack message cannot be reviewed as given, or undefined. */
export function slackWriteProblem(input: Record<string, unknown>): string | undefined {
  const extra = Object.keys(input).filter((key) => !SLACK_ALLOWED.includes(key));
  if (extra.length) {
    return `pi-messaging-bridge reviews only plain-text Slack messages, so ${formatRejectedKeys(extra)} is not allowed (blocks, attachments and extra fields are not supported). Nothing was sent.`;
  }
  if (typeof input.channel !== "string" || !SLACK_CHANNEL.test(input.channel)) {
    return "channel must be a Slack channel or DM ID (for example C01234567 or D01234567). Nothing was sent.";
  }
  if (typeof input.text !== "string" || input.text.trim() === "") {
    return "text must be the plain text of the Slack message. Nothing was sent.";
  }
  if (input.thread_ts !== undefined && (typeof input.thread_ts !== "string" || !SLACK_TS.test(input.thread_ts))) {
    return "thread_ts must be a Slack message timestamp (for example 1700000000.000100). Nothing was sent.";
  }
  return undefined;
}

/** What the Slack message review shows, every value escaped. */
export function slackReviewLines(input: Record<string, unknown>, from: string, channel?: SlackKnownChannel): ReviewLine[] {
  let hidden = 0;
  const shown = (value: string) => {
    const escaped = escapeReviewText(value);
    hidden += escaped.hidden;
    return escaped.text;
  };
  const oneLine = (value: string) => shown(value.replace(/\s+/g, " "));
  const channelId = String(input.channel);
  const lines: ReviewLine[] = [
    { text: "Send this Slack message", tone: "title" },
    { text: `From your ${oneLine(from)}`, tone: "muted" },
    { text: channel ? `To: ${oneLine(channel.name)} (${shown(channelId)})` : `To channel ID: ${shown(channelId)}` },
  ];
  if (!channel) lines.push({ text: "Channel name was not loaded in this session: verify the Channel ID before approving.", tone: "muted" });
  if (typeof input.thread_ts === "string") lines.push({ text: `Reply in thread ${shown(input.thread_ts)}`, tone: "muted" });
  const body = shown(String(input.text));
  if (hidden > 0) lines.push({ text: `⚠ Contains ${hidden} hidden or control characters, shown as ⟨U+…⟩. Check them before approving.`, tone: "warning" });
  lines.push({ text: "" }, { text: "Message:", tone: "muted" });
  for (const line of body.split("\n")) lines.push({ text: line, quoted: true });
  return lines;
}

/** Shows the exact Slack message and resolves true only when the user approves it; an abort closes it. */
export async function reviewSlack(ctx: ExtensionContext, input: Record<string, unknown>, from: string, channel?: SlackKnownChannel, signal?: AbortSignal): Promise<boolean> {
  return showReview(ctx, slackReviewLines(input, from, channel), "Review outgoing Slack message", "Approve and send", signal);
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

type ScrollableConfirmOptions = {
  title: string;
  body: string;
  confirmLabel?: string;
  theme: Pick<Theme, "fg" | "bold" | "inverse">;
  rows: () => number;
  finish: (confirmed: boolean) => void;
  requestRender: () => void;
  dispose?: () => void;
};

/** Full-height scrollable confirmation dialog for long setup instructions (such as JSON manifests). */
export class ScrollableConfirm implements Component {
  private readonly options: ScrollableConfirmOptions;
  private offset = 0;
  private pageSize = 1;
  private confirmFocused = true;

  constructor(options: ScrollableConfirmOptions) {
    this.options = options;
  }

  render(width: number): string[] {
    const { theme, rows } = this.options;
    const w = Math.max(width, 10);
    const content = this.options.body.split("\n").flatMap((line) => {
      const parts = wrapTextWithAnsi(line, w);
      return parts.length > 0 ? parts : [""];
    });
    const height = rows();
    let withHelp = true;
    let reserve = this.footer(w, content.length, content.length, 0, true).length;
    if (height - 2 - reserve < 1) {
      withHelp = false;
      reserve = this.footer(w, content.length, content.length, 0, false).length;
    }
    this.pageSize = Math.max(1, height - 2 - reserve);
    const last = Math.max(0, content.length - this.pageSize);
    this.offset = Math.min(Math.max(this.offset, 0), last);
    const visible = content.slice(this.offset, this.offset + this.pageSize);
    const footer = this.footer(w, content.length, this.offset, visible.length, withHelp);
    return [theme.fg("accent", theme.bold(this.options.title)), ...visible, ...footer, this.buttons()].map((row) =>
      truncateToWidth(row, width),
    );
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return this.options.finish(false);
    if (matchesKey(data, Key.enter)) return this.options.finish(this.confirmFocused);
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
      this.confirmFocused = !this.confirmFocused;
    } else if (matchesKey(data, Key.up) || data === "k") {
      this.offset--;
    } else if (matchesKey(data, Key.down) || data === "j") {
      this.offset++;
    } else if (matchesKey(data, Key.pageUp)) {
      this.offset -= Math.max(1, this.pageSize - 1);
    } else if (matchesKey(data, Key.pageDown) || data === " ") {
      this.offset += Math.max(1, this.pageSize - 1);
    } else if (matchesKey(data, Key.home)) {
      this.offset = 0;
    } else if (matchesKey(data, Key.end)) {
      this.offset = Number.MAX_SAFE_INTEGER;
    } else {
      return;
    }
    this.options.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.offset += event.wheelDelta;
    return { handled: true };
  }

  invalidate(): void {}

  dispose(): void {
    this.options.dispose?.();
  }

  private footer(width: number, total: number, offset: number, shown: number, withHelp: boolean): string[] {
    const { theme } = this.options;
    const lines: string[] = [];
    if (shown < total) {
      lines.push(theme.fg("muted", `Lines ${offset + 1}-${offset + shown} of ${total}`));
    }
    if (withHelp) {
      lines.push(theme.fg("muted", "↑↓ PgUp PgDn Home End scroll · Tab switch · Enter choose · Esc cancel"));
    }
    return lines.flatMap((line) => wrapTextWithAnsi(line, width));
  }

  private buttons(): string {
    const { theme } = this.options;
    const label = this.options.confirmLabel ?? "Continue";
    const confirm = this.confirmFocused ? theme.inverse(label) : label;
    const cancel = this.confirmFocused ? "Cancel" : theme.inverse("Cancel");
    return `  ${confirm}   ${cancel}`;
  }
}

/** Shows a scrollable confirmation screen in Pi's TUI overlay; falls back to ctx.ui.confirm when custom UI is unavailable. */
export function confirmScrollable(ctx: ExtensionContext, title: string, body: string, confirmLabel = "Continue"): Promise<boolean> {
  if (ctx.mode !== "tui" || !ctx.hasUI || ctx.signal?.aborted) return Promise.resolve(false);
  if (typeof ctx.ui.custom !== "function") return ctx.ui.confirm(title, body);
  return ctx.ui.custom<boolean>((tui, theme, _keybindings, done) => {
    let finished = false;
    const finish = (confirmed: boolean) => {
      if (finished) return;
      finished = true;
      ctx.signal?.removeEventListener("abort", onAbort);
      done(confirmed);
    };
    const onAbort = () => finish(false);
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    return new ScrollableConfirm({
      title,
      body,
      confirmLabel,
      theme,
      rows: () => tui.terminal.rows,
      finish,
      requestRender: () => tui.requestRender(),
      dispose: () => ctx.signal?.removeEventListener("abort", onAbort),
    });
  }, REVIEW_OVERLAY);
}
