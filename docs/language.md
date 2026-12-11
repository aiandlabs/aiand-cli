# Language and Localization

`aiand` supports English (`en`) and Japanese (`ja`) runtime output with zero external dependencies.

- **Japanese:** [言語設定とローカライズ](language.ja.md)

## Selecting a language

You can choose English or Japanese per command, per shell, per profile, or organization-wide via managed policy:

```bash
# One-off command override
aiand --lang ja status
aiand --lang en claude status

# Environment variable for the current shell
export AIAND_LANG=ja

# Persistent profile setting
aiand config set language ja
```

To inspect the active profile's stored settings or switch back to English:

```bash
aiand config
aiand config set language en
```

## Resolution precedence

`aiand` resolves the active display language in strict order (first match wins):

1. `--lang <en|ja>` CLI flag
2. `AIAND_LANG` environment variable
3. Managed enterprise policy (`language` setting)
4. Stored profile setting (`aiand config set language <en|ja>`)
5. OS / shell locale: `LC_ALL`, then `LC_MESSAGES`, then `LANG`, then the runtime system locale (`Intl.DateTimeFormat`)
6. Default: `en`

### POSIX `LC_ALL` precedence

When none of `--lang`, `AIAND_LANG`, managed policy, or profile `language` is set, `aiand` follows POSIX locale precedence: a non-empty `LC_ALL` always wins over `LC_MESSAGES` and `LANG`, including neutral values such as `LC_ALL=C` or `LC_ALL=POSIX` (which select English rather than falling through to `LANG=ja_JP.UTF-8`).

```bash
# Selects English even when LANG is Japanese
LC_ALL=C LANG=ja_JP.UTF-8 aiand status
```

## Managed enterprise policy (`language`)

IT administrators can set a default language across managed machines using the `language` policy setting (`en` or `ja`):

- **Windows (GPO / Intune):** `HKLM\Software\Policies\aiand\cli\language` (`REG_SZ`) — included in the ADMX/ADML (`en-US` and `ja-JP`) and Intune templates.
- **macOS (MDM / Jamf):** `language` string key in `com.aiand.cli.plist` / `.mobileconfig` / Jamf schema.
- **Linux:** `"language": "ja"` in `/etc/aiand/policy.json`.

Users can still pass `--lang` or set `AIAND_LANG` for a single command or shell session if they need English output for troubleshooting or scripting. See the [IT Administrator Deployment Guide](it-admin-deploy.md) for full policy templates.

## Scripting stability (`--json` and CLI contract)

Localization applies only to human-readable terminal text. The following surfaces stay invariant in English across all locales so scripts, automation, and the 1.0 CLI contract never break:

- Command names, agent IDs, aliases, and flag names
- Exit codes
- Configuration file paths and keys
- All `--json` output keys, enum values, and machine-readable payloads
