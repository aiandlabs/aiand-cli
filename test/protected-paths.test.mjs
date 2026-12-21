// .github/scripts/protected_paths.py against a stand-in `gh` on PATH, so the
// check's verdicts are pinned without GitHub: in particular, a PR whose file
// or commit list GitHub cut short fails instead of reporting that nothing
// protected changed, and no owner can self-approve or self-merge protected
// paths (whether as PR opener, commit author, or head committer).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { harnessEnv, plantWindowsTools } from "./helpers.mjs";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, ".github", "scripts", "protected_paths.py");
const WORKFLOW = readFileSync(join(ROOT, ".github", "workflows", "protected-paths.yml"), "utf8");
const REAL_CODEOWNERS = readFileSync(join(ROOT, ".github", "CODEOWNERS"), "utf8");
const PYTHON = [
  { command: "python3", args: [] },
  { command: "python", args: [] },
  ...(process.platform === "win32" ? [{ command: "py", args: ["-3"] }] : []),
].find(
  ({ command, args }) =>
    spawnSync(command, [...args, "-I", "-c", "import sys; sys.exit(sys.version_info < (3, 8))"], {
      stdio: "ignore",
    }).status === 0,
);
const skip = PYTHON ? false : "no Python 3.8+";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const PARENT = "d".repeat(40);
const CODEOWNERS = "/install.sh @owner-one @owner-two\n/.github/ @owner-one\n";

// The stand-in answers `gh api --paginate --slurp <path>` from a JSON map of
// path (query string dropped) to the pages to print. A value of
// { sequence: [...] } answers each call with the next entry.
const FAKE_GH = `
import fs from "node:fs";
const path = process.argv[process.argv.length - 1].split("?")[0];
const map = JSON.parse(fs.readFileSync(process.env.FAKE_GH_MAP, "utf8"));
let answer = map[path];
if (answer === undefined) {
  process.stderr.write("no fixture for " + path + "\\n");
  process.exit(1);
}
if (answer && answer.sequence) {
  const counter = process.env.FAKE_GH_MAP + "." + Buffer.from(path).toString("hex");
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
  fs.writeFileSync(counter, String(n + 1));
  answer = answer.sequence[Math.min(n, answer.sequence.length - 1)];
}
process.stdout.write(JSON.stringify(answer));
`;

const pr = (
  changedFiles,
  { head = HEAD, user = { login: "someone", type: "User" }, commits = 1 } = {},
) => ({
  base: { sha: "c".repeat(40) },
  head: { sha: head },
  user,
  ...(changedFiles === undefined ? {} : { changed_files: changedFiles }),
  ...(commits === undefined ? {} : { commits }),
});

const commit = ({
  sha = HEAD,
  author = { login: "someone", type: "User" },
  committer = { login: "someone", type: "User" },
} = {}) => ({ sha, author, committer });

const fileRows = (names) => names.map((filename) => ({ filename }));

// Split rows into pages of 100, the way `--slurp` returns them.
const pages = (rows) => {
  const out = [];
  for (let i = 0; i < rows.length; i += 100) out.push(rows.slice(i, i + 100));
  return out.length ? out : [[]];
};

function runCheck({
  prAnswer,
  files,
  commits = [commit()],
  reviews = [],
  codeowners = CODEOWNERS,
}) {
  const dir = mkdtempSync(join(tmpdir(), "aiand-protected-paths-"));
  try {
    const bin = join(dir, "bin");
    plantWindowsTools(bin, {
      [process.platform === "win32" ? "gh.exe" : "gh"]: FAKE_GH,
    });
    const home = join(dir, "home");
    const userProfile = join(dir, "user-profile");
    const aiandHome = join(dir, "aiand-home");
    const config = join(dir, "aiand-config");
    for (const directory of [home, userProfile, aiandHome, config]) mkdirSync(directory);
    const map = join(dir, "map.json");
    writeFileSync(
      map,
      JSON.stringify({
        "repos/o/r/pulls/7": prAnswer,
        "repos/o/r/contents/.github/CODEOWNERS": [
          { content: Buffer.from(codeowners).toString("base64") },
        ],
        "repos/o/r/pulls/7/files": pages(files),
        "repos/o/r/pulls/7/commits": pages(commits),
        "repos/o/r/pulls/7/reviews": [reviews],
      }),
    );
    const run = spawnSync(PYTHON.command, [...PYTHON.args, "-I", SCRIPT], {
      env: {
        ...harnessEnv(),
        PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
        HOME: home,
        USERPROFILE: userProfile,
        AIAND_HOME: aiandHome,
        AIAND_CONFIG_DIR: config,
        GH_TOKEN: "stub",
        REPO: "o/r",
        PR: "7",
        FAKE_GH_MAP: map,
      },
      encoding: "utf8",
    });
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an unprotected PR whose full list arrived passes", { skip }, () => {
  const names = Array.from({ length: 250 }, (_, i) => `docs/f${i}.md`);
  const run = runCheck({ prAnswer: [pr(250)], files: fileRows(names) });
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /No protected path changed\./);
});

test("a protected path without an owner's approval fails", { skip }, () => {
  const run = runCheck({ prAnswer: [pr(2)], files: fileRows(["README.md", "install.sh"]) });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /::error::install\.sh needs approval/);
});

test("a protected path approved by an independent human owner at the head passes", { skip }, () => {
  const run = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    reviews: [{ user: { login: "owner-one", type: "User" }, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /install\.sh: approved by owner-one/);
});

test("single-owner self-merge and self-approval are disallowed on protected paths", {
  skip,
}, () => {
  const opener = { login: "owner-one", type: "User" };
  const withoutReview = runCheck({
    prAnswer: [pr(1, { user: opener })],
    files: fileRows(["install.sh"]),
    commits: [commit({ author: opener, committer: opener })],
  });
  assert.equal(withoutReview.status, 1, withoutReview.out);
  assert.match(withoutReview.out, /::error::install\.sh needs approval/);

  const selfApproved = runCheck({
    prAnswer: [pr(1, { user: opener })],
    files: fileRows(["install.sh"]),
    commits: [commit({ author: opener, committer: opener })],
    reviews: [{ user: opener, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(selfApproved.status, 1, selfApproved.out);
  assert.match(selfApproved.out, /::error::install\.sh needs approval/);

  const peerApproved = runCheck({
    prAnswer: [pr(1, { user: opener })],
    files: fileRows(["install.sh"]),
    commits: [commit({ author: opener, committer: opener })],
    reviews: [{ user: { login: "owner-two", type: "User" }, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(peerApproved.status, 0, peerApproved.out);
  assert.match(peerApproved.out, /install\.sh: approved by owner-two/);
});

test("an owner who authored or committed a commit in the PR cannot approve it", { skip }, () => {
  const ownerOne = { login: "owner-one", type: "User" };
  const ownerTwo = { login: "owner-two", type: "User" };

  // PR opened by someone else, but head commit authored by owner-one.
  const authoredHead = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    commits: [
      commit({ sha: HEAD, author: ownerOne, committer: { login: "web-flow", type: "User" } }),
    ],
    reviews: [{ user: ownerOne, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(authoredHead.status, 1, authoredHead.out);
  assert.match(authoredHead.out, /::error::install\.sh needs approval/);

  // PR opened by someone else, head commit committed by owner-one (author is someone).
  const committedHead = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    commits: [
      commit({ sha: HEAD, author: { login: "someone", type: "User" }, committer: ownerOne }),
    ],
    reviews: [{ user: ownerOne, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(committedHead.status, 1, committedHead.out);
  assert.match(committedHead.out, /::error::install\.sh needs approval/);

  // owner-one authored an earlier commit in a multi-commit PR.
  const authoredEarlier = runCheck({
    prAnswer: [pr(1, { commits: 2 })],
    files: fileRows(["install.sh"]),
    commits: [
      commit({ sha: PARENT, author: ownerOne, committer: ownerOne }),
      commit({
        sha: HEAD,
        author: { login: "someone", type: "User" },
        committer: { login: "someone", type: "User" },
      }),
    ],
    reviews: [{ user: ownerOne, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(authoredEarlier.status, 1, authoredEarlier.out);
  assert.match(authoredEarlier.out, /::error::install\.sh needs approval/);

  // An independent owner (owner-two) can still approve that PR.
  const approvedByOther = runCheck({
    prAnswer: [pr(1, { commits: 2 })],
    files: fileRows(["install.sh"]),
    commits: [
      commit({ sha: PARENT, author: ownerOne, committer: ownerOne }),
      commit({
        sha: HEAD,
        author: { login: "someone", type: "User" },
        committer: { login: "someone", type: "User" },
      }),
    ],
    reviews: [{ user: ownerTwo, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(approvedByOther.status, 0, approvedByOther.out);
  assert.match(approvedByOther.out, /install\.sh: approved by owner-two/);
});

test("bot, stale, or dismissed approvals do not satisfy protected paths", { skip }, () => {
  const botReview = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    reviews: [{ user: { login: "owner-one", type: "Bot" }, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(botReview.status, 1, botReview.out);

  const staleReview = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    reviews: [
      { user: { login: "owner-one", type: "User" }, state: "APPROVED", commit_id: OTHER_HEAD },
    ],
  });
  assert.equal(staleReview.status, 1, staleReview.out);

  const dismissedReview = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    reviews: [
      { user: { login: "owner-one", type: "User" }, state: "APPROVED", commit_id: HEAD },
      { user: { login: "owner-one", type: "User" }, state: "DISMISSED", commit_id: HEAD },
    ],
  });
  assert.equal(dismissedReview.status, 1, dismissedReview.out);
});

// GitHub stops the list at 3000 files; the protected path is past the cut.
test("a list cut short of changed_files fails closed", { skip }, () => {
  const names = Array.from({ length: 3000 }, (_, i) => `docs/f${i}.md`);
  const run = runCheck({ prAnswer: [pr(3001)], files: fileRows(names) });
  assert.equal(run.status, 1, run.out);
  assert.match(
    run.out,
    /::error::Could not list every changed file: GitHub listed 3000 of the 3001/,
  );
  assert.doesNotMatch(run.out, /No protected path changed/);
});

test("a PR without changed_files fails closed", { skip }, () => {
  const run = runCheck({ prAnswer: [pr(undefined)], files: fileRows(["README.md"]) });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /::error::Could not list every changed file: GitHub did not report/);
});

test("a push while the files were listed fails closed", { skip }, () => {
  const run = runCheck({
    prAnswer: { sequence: [[pr(1)], [pr(1, { head: OTHER_HEAD })]] },
    files: fileRows(["README.md"]),
  });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /::error::Could not list every changed file: the PR changed/);
});

test("a commit list cut short, missing head, or racing with a push fails closed", { skip }, () => {
  const truncated = runCheck({
    prAnswer: [pr(1, { commits: 251 })],
    files: fileRows(["install.sh"]),
    commits: [commit()],
    reviews: [{ user: { login: "owner-one", type: "User" }, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(truncated.status, 1, truncated.out);
  assert.match(
    truncated.out,
    /::error::Could not list every PR commit: GitHub listed 1 of the 251/,
  );

  const missingHead = runCheck({
    prAnswer: [pr(1, { commits: 1 })],
    files: fileRows(["install.sh"]),
    commits: [commit({ sha: OTHER_HEAD })],
    reviews: [{ user: { login: "owner-one", type: "User" }, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(missingHead.status, 1, missingHead.out);
  assert.match(missingHead.out, /head commit .* was not present in the PR commits list/);

  const pushedWhileListing = runCheck({
    prAnswer: { sequence: [[pr(1)], [pr(1)], [pr(1, { head: OTHER_HEAD })]] },
    files: fileRows(["install.sh"]),
    commits: [commit()],
    reviews: [{ user: { login: "owner-one", type: "User" }, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(pushedWhileListing.status, 1, pushedWhileListing.out);
  assert.match(pushedWhileListing.out, /Could not list every PR commit: the PR changed/);
});

test("a renamed file counts once and both its names are judged", { skip }, () => {
  const run = runCheck({
    prAnswer: [pr(1)],
    files: [{ filename: "docs/old-installer.sh", previous_filename: "install.sh" }],
  });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /::error::install\.sh needs approval/);
});

test("unlinked commit author or committer fails closed on protected paths", { skip }, () => {
  const ownerOne = { login: "owner-one", type: "User" };
  const unlinkedAuthor = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    commits: [commit({ sha: HEAD, author: null, committer: { login: "someone", type: "User" } })],
    reviews: [{ user: ownerOne, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(unlinkedAuthor.status, 1, unlinkedAuthor.out);
  assert.match(unlinkedAuthor.out, /unlinked author identity/);

  const unlinkedCommitter = runCheck({
    prAnswer: [pr(1)],
    files: fileRows(["install.sh"]),
    commits: [commit({ sha: HEAD, author: { login: "someone", type: "User" }, committer: null })],
    reviews: [{ user: ownerOne, state: "APPROVED", commit_id: HEAD }],
  });
  assert.equal(unlinkedCommitter.status, 1, unlinkedCommitter.out);
  assert.match(unlinkedCommitter.out, /unlinked committer identity/);
});

test("protected-paths.yml runs only on pull_request_target from the default branch without PR code", () => {
  assert.match(WORKFLOW, /pull_request_target:/);
  assert.doesNotMatch(
    WORKFLOW,
    /^\s*pull_request_review:/m,
    "must not trigger on pull_request_review (which executes from the PR merge ref)",
  );
  assert.match(WORKFLOW, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.doesNotMatch(WORKFLOW, /pull_request\.head|head_ref|head\.sha/);
});

test("CODEOWNERS protects all security-critical paths", { skip }, () => {
  const criticalFiles = [
    "src/auth/login.ts",
    "src/config.ts",
    "src/config-files.ts",
    "src/policy.ts",
    "src/secrets.ts",
    "src/secrets-file.ts",
    "src/net/http.ts",
    "src/agents/registry.ts",
    "install.sh",
    "install.ps1",
    "package.json",
    "package-lock.json",
    "packaging/macos/entitlements.plist",
    "scripts/release.mjs",
    "scripts/offline-bundle.mjs",
    "scripts/build-packages.mjs",
    "scripts/build-prebuilt.mjs",
    ".github/workflows/publish.yml",
  ];
  const run = runCheck({
    prAnswer: [pr(criticalFiles.length)],
    files: fileRows(criticalFiles),
    codeowners: REAL_CODEOWNERS,
  });
  assert.equal(run.status, 1, run.out);
  for (const file of criticalFiles) {
    assert.match(
      run.out,
      new RegExp(`::error::${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} needs approval`),
      `${file} must require owner approval`,
    );
  }
});
