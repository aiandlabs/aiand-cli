// audit one long agent session captured by the mock gateway's
// long-session scenario (test/long-session-double.mjs). Each logged
// /v1/messages, /v1/chat/completions or /v1/responses row carries
// `longSession` {wire, kind, toolResults, inputTokens, continued}: the
// synthetic input size the mock reported for that request.

const isMessages = (row) =>
  row?.method === "POST" &&
  typeof row.path === "string" &&
  /\/v1\/(messages|chat\/completions|responses)$/.test(row.path) &&
  row.longSession !== undefined;

/**
 * The 40 user skills the harness installs. Each description starts with its
 * own token, so a description Claude Code drops (names only) or cuts short
 * is caught.
 */
export function longSessionSkills(count = 40) {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    const token = `LSKILL${n}`;
    const endToken = `END-LSKILL${n}`;
    return {
      name: `team-skill-${n}`,
      token,
      endToken,
      description: `${token}: use when the request is about area ${n} of the team's workflow, such as reviewing, documenting or releasing changes there; it runs the team's checklist for area ${n} and reports what it found, so do not improvise one (${endToken}).`,
    };
  });
}

/**
 * Check that Claude Code compacted before any main request went over
 * `ceiling`, kept every later request under it, and sent every skill
 * description in its first main request.
 */
export function auditLongSession(rows, { ceiling, skillTokens = [], skills = [] }) {
  if (!Number.isSafeInteger(ceiling) || ceiling <= 0) {
    throw new Error(`ceiling must be a positive integer, got ${JSON.stringify(ceiling)}`);
  }
  const messages = (Array.isArray(rows) ? rows : []).filter(isMessages);
  const main = messages.filter((row) => row.longSession.kind === "main");
  // A summary request is a compaction; so is a main request that carries
  // fewer tool results than the one before it, since however an agent
  // summarises (a request of its own, a local trim, a fresh thread), the
  // history it sends next is shorter.
  // One summary (however many requests it takes) and the shorter history
  // after it count once.
  const compactionIndexes = [];
  let previous = -1;
  let summarised = false;
  for (const [index, row] of messages.entries()) {
    const { kind, toolResults } = row.longSession;
    if (kind === "compaction") {
      if (!summarised) compactionIndexes.push(index);
      summarised = true;
    } else if (kind === "main") {
      // The shorter history a summary leads to is that summary, not another
      // compaction, even when the agent first retries its pending turn.
      if (previous >= 0 && toolResults < previous) {
        if (!summarised) compactionIndexes.push(index);
        summarised = false;
      }
      previous = toolResults;
    }
  }
  const firstCompaction = compactionIndexes[0] ?? -1;
  const firstOver = messages.findIndex(
    (row) => row.longSession.kind === "main" && row.longSession.inputTokens > ceiling,
  );
  const peak = main.reduce((max, row) => Math.max(max, row.longSession.inputTokens), 0);
  // The session went on: a main request at or after the first compaction.
  const resumed =
    firstCompaction >= 0 &&
    messages.slice(firstCompaction).some((row) => row.longSession.kind === "main");
  const firstBody = typeof main[0]?.body === "string" ? main[0].body : "";
  const expectedSkills =
    skills.length > 0
      ? skills.map((skill) => ({
          token: skill.token,
          markers: [skill.token, ...(skill.endToken ? [skill.endToken] : [])],
        }))
      : skillTokens.map((token) => ({ token, markers: [token] }));
  const missingSkills = expectedSkills
    .filter(({ markers }) => !markers.every((marker) => firstBody.includes(marker)))
    .map(({ token }) => token);

  const checks = [
    {
      id: "grew",
      what: `the session grew turn by turn (peak ${peak} input tokens)`,
      pass: main.length >= 2 && peak > main[0].longSession.inputTokens,
    },
    {
      id: "compacted",
      what: "the agent compacted (a summary request, or a shorter history after one)",
      pass: firstCompaction >= 0,
    },
    {
      id: "compacted-in-time",
      what: `the first compaction came before any main request went over ${ceiling} input tokens`,
      pass: firstCompaction >= 0 && (firstOver === -1 || firstCompaction < firstOver),
    },
    {
      id: "stayed-under",
      what: `no main request went over ${ceiling} input tokens`,
      pass: firstOver === -1,
    },
    {
      id: "continued",
      what: "the session went on after compacting",
      pass: resumed,
    },
    ...(expectedSkills.length > 0
      ? [
          {
            id: "skills",
            what: `the first main request carried all ${expectedSkills.length} skill descriptions`,
            pass: main.length > 0 && missingSkills.length === 0,
          },
        ]
      : []),
  ];

  return {
    ok: checks.every((check) => check.pass),
    ceiling,
    peak,
    mainRequests: main.length,
    compactions: compactionIndexes.length,
    missingSkills,
    timeline: messages.map((row) => ({
      kind: row.longSession.kind,
      toolResults: row.longSession.toolResults,
      inputTokens: row.longSession.inputTokens,
      continued: row.longSession.continued,
    })),
    checks,
  };
}
