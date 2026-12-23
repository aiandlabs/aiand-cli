# Demo recordings

Zero-secret, deterministic terminal recordings of the CLI for code.aiand.com,
the READMEs and docs.aiand.com. Development tooling only: nothing here is in
the npm package.

Every scene runs against a loopback stand-in for the gateway, in a throwaway
home directory, with a fake key (`sk-demo-aiand-…`) and stand-ins for every
agent binary. Nothing reaches the network: `test/net-guard.mjs` is preloaded
into every `aiand` process.

## Scenes

| Scene | Shows |
|---|---|
| s1 | Install, sign in with a pasted key, `aiand claude on`, launch |
| s2 | Drift case 3: two auxiliary Claude Code slots blocked; details, update, launch |
| s3 | Drift case 4: the primary model blocked; pick an allowed one |
| s4 | `aiand claude status` per-slot proof, then `aiand status` |
| s5 | `aiand sync --check`, then `aiand sync --yes` |
| s6 | Help and status in English and in Japanese |
| s7 | OpenCode, Codex, the Copilot CLI and Pi wired from one sign-in |
| s8 | `/etc/aiand/policy.json` managed policy: locked settings and `managed_policy` drift |

Each is recorded in English (`en`) and Japanese (`ja`).

## Files

- `scenes.mjs`: each scene's setup and the commands typed. The one source for
  both the tapes and the transcripts.
- `gateway.mjs`: the demo gateway (`scripts/policy-metaharness/strict-gateway.mjs`
  as "Acme Corp", `demo@example.com`, restricted model policy).
- `sandbox.mjs`: the throwaway machine (`createSandbox` from the metaharness),
  with `/home/demo` as the home directory.
- `preload.mjs`, `agent-stub.mjs`, `secret-tool-stub.mjs`: the network guard,
  agent stand-ins and keyring stand-in the sandbox puts in place.
- `run.mjs`: prepares a scene and opens a shell in it, or prints its transcript.
- `tapes.mjs`: writes `tapes/<scene>.<lang>.tape` from `scenes.mjs`. Don't edit
  the tapes by hand. `tapes/theme.tape` is the shared look.
- `render.mjs` and `Dockerfile`: VHS in a pinned container.

## Changing CLI output

`test/demo-transcripts.test.mjs` runs every scene and compares its output with
`docs/assets/demos/<scene>.<lang>.txt`. When CLI wording changes:

```sh
npm run build
node scripts/demo/run.mjs all --lang all --transcript --write
```

Then re-render the media (below) so the recordings match the transcripts.

The terminal image in the READMEs, `docs/assets/aiand-status.<lang>.svg`, is drawn
by hand from scene `s7`. If the test names a line in it, edit that text in the SVG.

## Changing a scene

Edit `scenes.mjs`, then regenerate the tapes and transcripts:

```sh
node scripts/demo/tapes.mjs
node scripts/demo/run.mjs all --lang all --transcript --write
```

To try a scene by hand, run `node scripts/demo/run.mjs s2 --lang ja` and type
into the shell it opens. `exit` ends it.

## Rendering

You need Docker and a built CLI:

```sh
npm run build
node scripts/demo/render.mjs              # every scene, both languages
node scripts/demo/render.mjs s1 s2 --lang ja
```

There are no bind mounts: the sources go into the container as a tar on
stdin, and the media come back the same way. That works with Docker Desktop,
Colima and CI alike. Results:

- `site/media/<scene>.<lang>.{mp4,webm,png}`: the video and its poster, served
  at `https://code.aiand.com/media/`.
- `docs/assets/demos/<scene>.<lang>.gif`: GIFs, at most 2 MB each.
- `docs/assets/demos/<scene>-<still>.<lang>.png`: stills for the READMEs and docs.

The **Demos** workflow (`.github/workflows/demos.yml`) does the same thing.
Run it by hand, or add the `demos` label to a pull request. It uploads the
media as an artifact, and a maintainer commits what they want to keep.

The VHS image is pinned by digest. Bump it in the `Dockerfile` with its tag in
the comment, the same way as the workflow actions.
