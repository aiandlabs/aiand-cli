import { stderr, stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { CliError, cancelled, EXIT } from "./errors.js";
import { msg } from "./i18n.js";
import { KEY, type PromptInput, type PromptOutput } from "./select.js";

/**
 * Read a single line of visible (echoed) input from stdin. Used by `readSecret`
 * on the non-TTY / no-raw-mode path. Prompt chrome goes to stderr so `--json`
 * stdout stays pure.
 */
export async function readLineVisible(
  prompt: string,
  options: { input?: PromptInput; output?: PromptOutput } = {},
): Promise<string> {
  // Unchecked casts: FakeInput tests satisfy the readline shape but not the
  // full stream surface. try/finally: a leaked interface keeps stdin open
  // after a paste login and hangs the process.
  const input = options.input ?? stdin;
  const output = options.output ?? stderr;
  const rl = createInterface({
    input: input as unknown as NodeJS.ReadableStream,
    output: output as unknown as NodeJS.WritableStream,
  });
  try {
    return await new Promise<string>((resolve, reject) => {
      // readline leaves question() pending when stdin ends before a newline.
      // Treat that as empty input so required prompts can report a usage error
      // instead of letting an otherwise idle process exit successfully.
      const onEnd = () => resolve("");
      input.on("end", onEnd);
      rl.question(prompt).then(
        (answer) => {
          input.removeListener("end", onEnd);
          resolve(answer);
        },
        (error) => {
          input.removeListener("end", onEnd);
          reject(error);
        },
      );
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw cancelled();
    throw error;
  } finally {
    rl.close();
  }
}

/** Raw mode, or false where the terminal cannot give it (no setRawMode, or it throws). */
function enterRawMode(input: PromptInput): boolean {
  if (typeof input.setRawMode !== "function") return false;
  try {
    input.setRawMode(true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a secret from stdin, echoing a `*` mask per character on a TTY so a
 * paste is visible (and a backspace erases one mask char) without revealing the
 * key. Windows consoles take the same raw path: Enter arrives as `\r`,
 * Backspace as `\b`, Ctrl+C as `\x03`, and a Ctrl+V or right-click paste as
 * one burst of characters. Only a non-TTY, or a terminal with no raw mode,
 * falls back to visible input. Ctrl-C exits 130. Prompt and mask go to
 * stderr so `--json` stdout stays pure.
 */
export async function readSecret(
  prompt: string,
  options: {
    allowEmpty?: boolean;
    /** Test seam: raw-mode input stream (defaults to the real stdin). */
    input?: PromptInput;
    /** Test seam: where the mask echo is written (defaults to stderr). */
    output?: PromptOutput;
  } = {},
): Promise<string> {
  const { allowEmpty = false, output = stderr } = options;
  const input: PromptInput = options.input ?? stdin;
  if (!input.isTTY || !enterRawMode(input)) {
    if (input.isTTY) {
      output.write(
        `Note: input is visible ${process.platform === "win32" ? "on Windows" : "on this terminal"}.\n`,
      );
    }
    const line = (await readLineVisible(prompt, { input, output })).trim();
    if (!allowEmpty && !line)
      throw new CliError(msg("Input required.", "入力が必要です。"), {
        exitCode: EXIT.ERROR,
        hint: msg(
          "Provide a key at the prompt, or set AIAND_API_KEY for scripts and CI.",
          "プロンプトでキーを入力するか、スクリプトや CI では AIAND_API_KEY を設定してください。",
        ),
      });
    return line;
  }

  output.write(prompt);
  input.resume();
  input.setEncoding("utf8");

  let value = "";
  // Escape state persists across chunks so a CSI split over two writes is
  // still swallowed as one sequence (same shape as select.ts createKeyParser).
  let pendingEsc = false;
  let inEscape = false;
  try {
    value = await new Promise<string>((resolve, reject) => {
      const stop = () => {
        input.removeListener("data", onData);
        input.removeListener("end", onEnd);
      };
      const onEnd = () => {
        stop();
        reject(
          new CliError("Input ended.", {
            hint: "This prompt needs an interactive terminal.",
          }),
        );
      };
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === KEY.CTRL_C) {
            stop();
            output.write("^C\n");
            reject(cancelled());
            return;
          }
          if (char === KEY.ENTER_CR || char === KEY.ENTER_LF) {
            stop();
            resolve(value);
            return;
          }
          if (inEscape) {
            const code = char.codePointAt(0) ?? 0;
            if (code >= 0x40 && code <= 0x7e) {
              inEscape = false;
              pendingEsc = false;
              continue;
            }
            if (code >= 0x20 && code <= 0x3f) {
              continue;
            }
            inEscape = false;
            pendingEsc = false;
          }
          if (pendingEsc) {
            if (char === "[" || char === "O") {
              inEscape = true;
              continue;
            }
            pendingEsc = false;
            if (char === KEY.ESC) {
              pendingEsc = true;
              continue;
            }
          } else if (char === KEY.ESC) {
            pendingEsc = true;
            continue;
          }
          if (char === KEY.BACKSPACE_DEL || char === KEY.BACKSPACE_BS) {
            if (value) {
              value = value.slice(0, -1);
              output.write(String.fromCharCode(8, 32, 8)); // backspace-space-backspace: erase one mask char
            }
            continue;
          }
          const code = char.codePointAt(0) ?? 0;
          if (code < 0x20 || (code >= 0x80 && code <= 0x9f)) {
            continue; // C0/C1 controls (Tab, Ctrl-D, etc.) are not key material
          }
          value += char;
          output.write("*"); // mask echo: confirms a paste landed without showing the key
        }
      };
      input.on("data", onData);
      input.on("end", onEnd);
    });
  } finally {
    try {
      input.setRawMode(false);
    } catch {
      // Raw mode was already gone (a console that closed under us): the result or the Ctrl-C exit code stands.
    }
    // resume() above holds the event loop open; without this the command
    // finishes but the process never exits (`aiand login --paste` on a TTY).
    // A later reader (readline, readStdin) resumes stdin itself.
    if (typeof input.pause === "function") {
      try {
        input.pause();
      } catch {
        // The stream may already be closed; keep the prompt result and raw-mode reset.
      }
    }
    output.write("\n");
  }

  const trimmed = value.trim();
  if (!allowEmpty && !trimmed)
    throw new CliError("Input required.", {
      exitCode: EXIT.ERROR,
      hint: "Provide a key at the prompt, or set AIAND_API_KEY for scripts and CI.",
    });
  return trimmed;
}

/**
 * Whether this CLI can ask the user anything interactively. Prompts keyed on
 * this return their default instead of hanging in CI and pipes.
 */
export function isInteractive(): boolean {
  return stdin.isTTY === true && stdout.isTTY === true;
}

/**
 * Ask a yes/no question. Non-TTY returns the default instead of hanging, so
 * CI gets deterministic behavior for every interactive gate.
 */
export async function confirm(
  message: string,
  options: {
    default?: boolean;
    /** Test seam: input stream (defaults to stdin). */
    input?: PromptInput;
    /** Test seam: output stream (defaults to stderr via readLineVisible). */
    output?: PromptOutput;
  } = {},
): Promise<boolean> {
  const fallback = options.default ?? false;
  const input = options.input ?? stdin;
  const interactive = options.input ? input.isTTY : isInteractive();
  if (!interactive) return fallback;

  const hint = fallback ? "[Y/n] " : "[y/N] ";
  const answer = (await readLineVisible(`${message} ${hint}`, options))
    .normalize("NFKC")
    .trim()
    .toLowerCase();
  if (answer === "") return fallback;
  return answer === "y" || answer === "yes";
}
