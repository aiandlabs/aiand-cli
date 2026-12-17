import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { confirm } from "../../cli/prompt.js";

// A credentials.json outside ~/.sakana is readable by Sakana's shell
// tools. Signed macOS builds use a shared Keychain entry instead. Sakana
// strips its provider key from shell commands, but other helpers inherit
// the environment. Never silently move a stored key into that environment.
export async function authorizeSessionKey(apiKey: string, ask = confirm): Promise<void> {
  if (process.env.AIAND_API_KEY?.trim() === apiKey) return;
  const allowed = await ask(
    msg(
      "Allow Sakana Code and its helpers (including Git and your editor) to receive your saved ai& key in the environment for this session?",
      "このセッションに限り、保存済みの ai& キーを環境変数で Sakana Code と補助プログラム（Git やエディターなど）に渡してもよろしいですか？",
    ),
  );
  if (!allowed) {
    throw new CliError(
      msg(
        "Sakana Code needs permission to use the saved key. For scripts, supply AIAND_API_KEY in the environment.",
        "Sakana Code で保存済みのキーを使用するには許可が必要です。スクリプトでは環境変数 AIAND_API_KEY を指定してください。",
      ),
    );
  }
}
