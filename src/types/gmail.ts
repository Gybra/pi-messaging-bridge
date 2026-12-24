export type GmailClient = {
  clientId: string;
  clientSecret: string;
};

export type GmailToken = {
  clientId: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  email?: string;
};

export type GmailFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type GmailOAuthOptions = {
  fetch?: GmailFetch;
  /** Opens the Google consent URL in the user's browser; omitted uses the OS default opener. */
  openBrowser?: (url: string) => Promise<void> | void;
  /** Called with the authorization URL once the loopback listener is ready. */
  onAuthUrl?: (url: string) => void;
  /** Timeout in milliseconds waiting for the OAuth callback (default 3 minutes). */
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type GmailAttachment = {
  name: string;
  mime: string;
  bytes: Uint8Array;
};

export type ResolvedGmailAttachment = GmailAttachment & {
  size: number;
  sha256: string;
};

export type RawEmailInput = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  attachments?: readonly GmailAttachment[];
};
