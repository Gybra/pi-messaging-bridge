export const ERROR_CODES = [
  "unknown_provider",
  "unknown_account",
  "ambiguous_account",
  "unavailable",
  "unsupported",
  "not_permitted",
  "invalid_request",
  "provider_error",
] as const;

/** A failure the model can act on. `code` is stable; the message is guidance in plain words. */
export class MessagingError extends Error {
  readonly code: (typeof ERROR_CODES)[number];

  constructor(code: (typeof ERROR_CODES)[number], message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Guidance for any failure; unexpected errors never expose their details. On a send, only failures
 * raised before the provider was called are certain to have sent nothing; the provider's own error
 * text says whether its send happened.
 */
export function errorText(error: unknown, sending: boolean): string {
  if (!(error instanceof MessagingError)) {
    return sending ? "pi-messaging-bridge failed unexpectedly; the message may or may not have been sent. Ask the user to check before retrying." : "pi-messaging-bridge failed unexpectedly.";
  }
  return sending && error.code !== "provider_error" ? `${error.message} Nothing was sent.` : error.message;
}
