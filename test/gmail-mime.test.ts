import assert from "node:assert/strict";
import test from "node:test";
import { buildMimeEmail, buildRawEmail, mimeHeader, parseAddressList, parseGmailMessage } from "../src/gmail/mime.ts";

const b64u = (text: string) => Buffer.from(text, "utf8").toString("base64url");

test("parseAddressList respects commas inside quoted display names", () => {
  const list = parseAddressList('"Lovelace, Ada" <ada@example.com>, bob@example.com, "Grace" <grace@example.com>');
  assert.deepEqual(list, [
    { id: "ada@example.com", email: "ada@example.com", name: "Lovelace, Ada" },
    { id: "bob@example.com", email: "bob@example.com", name: undefined },
    { id: "grace@example.com", email: "grace@example.com", name: "Grace" },
  ]);
});

test("parseGmailMessage decodes multipart plain text, headers, labels and attachments", () => {
  const msg = parseGmailMessage({
    id: "m100",
    threadId: "t100",
    labelIds: ["INBOX", "UNREAD"],
    internalDate: "1736500000000",
    payload: {
      mimeType: "multipart/mixed",
      headers: [
        { name: "From", value: "Ada <ada@example.com>" },
        { name: "To", value: "bob@example.com" },
        { name: "Cc", value: "carol@example.com" },
        { name: "Subject", value: "Quarterly update" },
        { name: "Date", value: "Fri, 10 Jan 2025 10:00:00 +0000" },
        { name: "Message-ID", value: "<m100@example.com>" },
      ],
      parts: [
        {
          mimeType: "multipart/alternative",
          parts: [
            { mimeType: "text/plain", body: { data: b64u("Hello team,\nAll good.") } },
            { mimeType: "text/html", body: { data: b64u("<p>Hello team,<br>All good.</p>") } },
          ],
        },
        {
          mimeType: "application/pdf",
          filename: "report.pdf",
          body: { attachmentId: "att-1", size: 4096 },
        },
        {
          partId: "2",
          mimeType: "image/png",
          filename: "chart.png",
          body: { attachmentId: "att-rotating-2", size: 512 },
        },
      ],
    },
  });

  assert.equal(msg.id, "m100");
  assert.equal(msg.conversationId, "t100");
  assert.equal(msg.from.email, "ada@example.com");
  assert.equal(msg.from.name, "Ada");
  assert.deepEqual(msg.to?.map((p) => p.email), ["bob@example.com"]);
  assert.deepEqual(msg.cc?.map((p) => p.email), ["carol@example.com"]);
  assert.equal(msg.subject, "Quarterly update");
  assert.equal(msg.text, "Hello team,\nAll good.");
  assert.equal(msg.sentAt, "2025-01-10T10:00:00.000Z");
  assert.equal(msg.outgoing, false);
  assert.deepEqual(msg.labels, ["INBOX", "UNREAD"]);
  assert.deepEqual(msg.attachments, [
    { id: "att-1", name: "report.pdf", mime: "application/pdf", size: 4096 },
    { id: "2", name: "chart.png", mime: "image/png", size: 512 },
  ]);
  assert.equal(mimeHeader({ headers: [{ name: "message-id", value: "<x@y>" }] }, "Message-ID"), "<x@y>");
});

test("parseGmailMessage falls back to stripped HTML when text/plain is absent", () => {
  const msg = parseGmailMessage({
    id: "m101",
    threadId: "t101",
    labelIds: ["SENT"],
    internalDate: "1736500000000",
    payload: {
      mimeType: "text/html",
      headers: [{ name: "From", value: "me@example.com" }],
      body: { data: b64u("<style>p{color:red}</style><p>Hello &amp; welcome!<br/>Line 2</p>") },
    },
  });
  assert.equal(msg.outgoing, true);
  assert.equal(msg.text, "Hello & welcome!\nLine 2");
  assert.equal(msg.sentAt, new Date(1736500000000).toISOString());
});

test("buildRawEmail encodes UTF-8 subject, threading headers and rejects header injection", () => {
  const raw = buildRawEmail({
    to: ["ada@example.com"],
    cc: ["bob@example.com"],
    bcc: ["secret@example.com"],
    subject: "Caffè ☕",
    body: "Ciao Ada,\nCi vediamo alle 15!",
    inReplyTo: "<prev@example.com>",
    references: "<root@example.com> <prev@example.com>",
  });
  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  assert.match(decoded, /^To: ada@example\.com\r\n/);
  assert.match(decoded, /\r\nCc: bob@example\.com\r\n/);
  assert.match(decoded, /\r\nBcc: secret@example\.com\r\n/);
  assert.match(decoded, /\r\nSubject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r\n/);
  assert.match(decoded, /\r\nIn-Reply-To: <prev@example\.com>\r\n/);
  assert.match(decoded, /\r\nReferences: <root@example\.com> <prev@example\.com>\r\n/);
  assert.match(decoded, /\r\nContent-Type: text\/plain; charset="UTF-8"\r\n/);
  const bodyB64 = decoded.split("\r\n\r\n")[1].replace(/\r\n/g, "");
  assert.equal(Buffer.from(bodyB64, "base64").toString("utf8"), "Ciao Ada,\nCi vediamo alle 15!");

  assert.throws(() => buildRawEmail({ to: ["ada@example.com\r\nBcc: evil@example.com"], body: "hi" }), /must not contain line breaks/);
  assert.throws(() => buildRawEmail({ to: ["ada@example.com"], subject: "ok\nInjected: yes", body: "hi" }), /must not contain line breaks/);
});

test("parseGmailMessage decodes non-UTF-8 charsets (ISO-8859-1 / windows-1252)", () => {
  // "Caffè è più buono" encoded in ISO-8859-1 (latin1)
  const latin1Bytes = Buffer.from("Caff\xe8 \xe8 pi\xf9 buono", "latin1");
  const msg = parseGmailMessage({
    id: "m102",
    threadId: "t102",
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "ada@example.com" },
        { name: "Content-Type", value: 'text/plain; charset="ISO-8859-1"' },
      ],
      body: { data: latin1Bytes.toString("base64url") },
    },
  });
  assert.equal(msg.text, "Caffè è più buono");
});

test("buildRawEmail folds long non-ASCII Subject into <=75-char RFC 2047 encoded-words and folds References", () => {
  const longSubject = "Aggiornamento molto lungo con caratteri accentati: è, à, ò, ù, ì — verifica piegatura RFC 2047";
  const refs = "<msg-1@example.com> <msg-2@example.com> <msg-3@example.com> <msg-4@example.com> <msg-5@example.com>";
  const decoded = Buffer.from(
    buildRawEmail({ to: ["ada@example.com"], subject: longSubject, references: refs, body: "ok" }),
    "base64url",
  ).toString("utf8");
  const headerBlock = decoded.split("\r\n\r\n")[0];
  const encodedWords = headerBlock.match(/=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/g) ?? [];
  assert.ok(encodedWords.length >= 2, "long UTF-8 subject must split into multiple encoded-words");
  for (const word of encodedWords) {
    assert.ok(word.length <= 75, `encoded-word exceeds 75 chars: ${word.length}`);
  }
  const refLineMatch = headerBlock.match(/References: [\s\S]*?(?=\r\n[A-Z])/);
  assert.ok(refLineMatch && refLineMatch[0].includes("\r\n "), "long References header must fold across lines");
});

test("buildMimeEmail builds multipart/mixed with one or more attachments, binary bytes and RFC 5987 filenames", () => {
  const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
  const noteBytes = Buffer.from("Riepilogo caffè", "utf8");
  const mime = buildMimeEmail({
    to: ["ada@example.com"],
    subject: "Allegati",
    body: "Ecco i due file.",
    inReplyTo: "<prev@example.com>",
    references: "<prev@example.com>",
    attachments: [
      { name: 'report "Q4".pdf', mime: "application/pdf", bytes: pdfBytes },
      { name: "caffè finale.txt", mime: "text/plain", bytes: noteBytes },
    ],
  });

  const boundaryMatch = mime.match(/Content-Type: multipart\/mixed; boundary="([^"]+)"\r\n/);
  assert.ok(boundaryMatch, "expected multipart/mixed Content-Type with boundary");
  const boundary = boundaryMatch[1];
  assert.match(mime, /\r\nIn-Reply-To: <prev@example\.com>\r\n/);

  const parts = mime.split(`--${boundary}`);
  // parts[0] = outer headers, parts[1] = text/plain, parts[2] = pdf, parts[3] = txt, parts[4] = "--\r\n" or "--"
  assert.equal(parts.length, 5);

  const textBody = parts[1].split("\r\n\r\n")[1].trim().replace(/\r\n/g, "");
  assert.equal(Buffer.from(textBody, "base64").toString("utf8"), "Ecco i due file.");

  assert.match(parts[2], /Content-Type: application\/pdf; name="report \\"Q4\\"\.pdf"/);
  assert.match(parts[2], /Content-Disposition: attachment; filename="report \\"Q4\\"\.pdf"/);
  const decodedPdf = Buffer.from(parts[2].split("\r\n\r\n")[1].trim().replace(/\r\n/g, ""), "base64");
  assert.deepEqual(decodedPdf, pdfBytes);

  assert.match(parts[3], /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(parts[3], /Content-Disposition: attachment; filename="caff_ finale\.txt";\r\n filename\*=UTF-8''caff%C3%A8%20finale\.txt/);
  const decodedNote = Buffer.from(parts[3].split("\r\n\r\n")[1].trim().replace(/\r\n/g, ""), "base64");
  assert.deepEqual(decodedNote, noteBytes);
});

test("buildMimeEmail folds long non-ASCII filenames under 998 chars per line and omits UTF-8 charset on invalid UTF-8", () => {
  const longName = `caffè ${"(report) ".repeat(24)}.txt`;
  const mime = buildMimeEmail({
    to: ["ada@example.com"],
    body: "Check headers",
    attachments: [{ name: longName, mime: "text/plain", bytes: Buffer.from([0xff, 0xfe, 0x00]) }],
  });
  for (const line of mime.split("\r\n")) {
    assert.ok(line.length <= 998, `MIME line exceeds 998 chars: ${line.length}`);
  }
  assert.doesNotMatch(mime, /Content-Type: text\/plain; charset="UTF-8"; name=/);
});
