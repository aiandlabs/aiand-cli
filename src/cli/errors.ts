import { msg } from "./i18n.js";
import { safeLine } from "./output.js";

/** Process exit codes; docs/commands.md "Exit codes" documents each one. */
export const EXIT = {
  OK: 0,
  ERROR: 1,
  /** Not signed in, or the session could not be refreshed. */
  NOT_SIGNED_IN: 2,
  /** Login denied in the browser, or the device code expired. */
  LOGIN_DENIED: 3,
  /** A bug in the CLI (EX_SOFTWARE). */
  BUG: 70,
  /** Unknown command or missing agent binary. */
  NOT_FOUND: 127,
  /** Interrupted: SIGINT / Ctrl-C (128 + 2). */
  INTERRUPTED: 130,
} as const;

/**
 * Status codes the CLI assigns itself when there is no usable HTTP response.
 * UNREACHABLE: the request never got an answer (network failure).
 * BAD_GATEWAY: the gateway answered with a body that is not valid JSON.
 */
export const SYNTHETIC_STATUS = {
  UNREACHABLE: 0,
  BAD_GATEWAY: 502,
} as const;

export class CliError extends Error {
  readonly exitCode: number;
  readonly hint?: string;

  constructor(message: string, opts: { exitCode?: number; hint?: string } = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = opts.exitCode ?? EXIT.ERROR;
    this.hint = opts.hint;
  }
}

export const CANCELLED_MESSAGE = "Cancelled.";
export const LOGIN_CANCELLED_MESSAGE = "Login cancelled.";

/** The user cancelled (Ctrl-C, Esc): exit 130 with a one-line message. */
export function cancelled(): CliError {
  return new CliError(msg(CANCELLED_MESSAGE, "キャンセルしました。"), {
    exitCode: EXIT.INTERRUPTED,
  });
}

/** A sign-in the user cancelled mid-flow. */
export function loginCancelled(): CliError {
  return new CliError(msg(LOGIN_CANCELLED_MESSAGE, "サインインをキャンセルしました。"), {
    exitCode: EXIT.INTERRUPTED,
  });
}

/** A stored sign-in exists, but for an endpoint other than the one asked for. */
export class NotBoundError extends CliError {
  constructor(message: string, hint: string) {
    super(message, { exitCode: EXIT.NOT_SIGNED_IN, hint });
    this.name = "NotBoundError";
  }
}

export class NotLoggedInError extends CliError {
  constructor() {
    super(msg("Not logged in.", "サインインしていません。"), {
      exitCode: EXIT.NOT_SIGNED_IN,
      hint: msg("Run `aiand login` first.", "先に `aiand login` を実行してください。"),
    });
    this.name = "NotLoggedInError";
  }
}

export class ApiError extends CliError {
  readonly status: number;
  readonly requestId?: string;
  readonly type?: string;

  constructor(
    status: number,
    message: string,
    opts: { requestId?: string; type?: string; hint?: string } = {},
  ) {
    // A message, request id and type quote the gateway's response, so they are
    // made safe once, here, and every later print or log is safe with them.
    super(safeLine(String(message)), { exitCode: EXIT.ERROR, hint: opts.hint });
    this.name = "ApiError";
    this.status = status;
    this.requestId = opts.requestId === undefined ? undefined : safeLine(String(opts.requestId));
    this.type = opts.type === undefined ? undefined : safeLine(String(opts.type));
  }
}
