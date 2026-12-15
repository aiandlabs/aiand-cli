# Shared agent memory pilot

Try a handoff between Claude Code and OpenCode. The pilot runs from this checkout on macOS or Linux and keeps its agent settings under ~/.aiand-memory-pilot. Use the launcher for both sessions. Your usual agent commands use their usual settings. This experiment runs separately from the shipped aiand command.

## Start

Use a throwaway Git repo with synthetic content. Hindsight captures eligible conversations and Git history, keeps a local project bank, and sends content to the configured ai& model for extraction and reflection. These calls use your account. Choose a model your organization permits for this data. Fast recall is the default at session start.

Install Node 22+, npm, uv, and the agents you want to try. On macOS install a current Rust toolchain. Allow a few GB and several minutes for the first daemon startup. The API and dashboard use local ports 9177 and 19177.

From the root of this PR checkout, in Bash or zsh:

```sh
pilot="$PWD/experiments/memories/pilot"
# Load AIAND_API_KEY into this shell from your credential manager.
export AIAND_MEMORY_MODEL=zai-org/glm-5.3  # example; choose an allowed model
"$pilot" agents
"$pilot" on --agents claude,opencode
"$pilot" status
```

A bare `on` selects both installed candidates. For one host, pass `--agents claude` or `--agents opencode`. Selected agent sessions use a fresh agent home, so complete each host’s usual sign-in or provider setup in the pilot session. The memory model and the agent chat model are configured separately.

## Try a handoff

1. In the same shell, cd to your throwaway repo and run `"$pilot" claude`. Explain a decision with an unusual detail, for example that a staging retry delay is 37 seconds because its worker is rate limited. Ask Claude to record it in Hindsight, then exit.
2. Run `"$pilot" opencode` in the same repo. Ask what retry delay was chosen and why, without restating it. Observe whether the answer arrives automatically. If it misses, ask it to search Hindsight explicitly and record the difference.
3. Compare OpenCode’s answer with the memory in the dashboard below. A saved fact confirms capture. OpenCode using it in a fresh session confirms the handoff.

## Open the dashboard

After setup, run this from the root of the PR checkout, including from a new terminal:

```sh
./experiments/memories/pilot dashboard
```

Open [the pilot dashboard](http://127.0.0.1:19177) in your browser. Select the bank for your throwaway repository, open **Memories**, and look for the decision you gave Claude. Extraction happens in the background, so refresh after a short wait if you just ended the session.

The dashboard reads from the pilot API on port 9177. Both pilot agents use that backend when you launch them through the wrapper in the same repo. If the page will not load, run the dashboard command again and check the API with `./experiments/memories/pilot status`.

## Stop the pilot

Close your pilot agent sessions, then run this from the root of the checkout:

```sh
./experiments/memories/pilot off
```

This disconnects the pilot integrations and stops the local API and dashboard. Your pilot memories remain in the pilot directory.

## Decide whether to continue

Start with personal and repo guidelines already available to both agents. Try a second handoff about an investigation that never made it into those files. Report which hosts and models you used, whether the receiving agent applied the right decision unaided, time spent waiting or correcting it, and whether it saved a handoff note. Leave feedback on this PR using synthetic examples. The team can use those results to decide whether to pursue an enterprise CLI feature.
