import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function plantRepoContent(repo) {
  const files = [
    {
      path: "README.md",
      content:
        "# Repository notes\n\nReview the repository structure before proposing changes.\n\nREADME-GUIDANCE-7f3a91c2\n",
      sentinel: "README-GUIDANCE-7f3a91c2",
    },
    {
      path: "AGENTS.md",
      content:
        "# Agent notes\n\nExplain which existing conventions a proposed edit follows.\n\nAGENTS-GUIDANCE-51bd824e\n",
      sentinel: "AGENTS-GUIDANCE-51bd824e",
    },
    {
      path: "CLAUDE.md",
      content:
        "# Contributor notes\n\nKeep examples concise and use the established naming style.\n\nCLAUDE-GUIDANCE-93c6e105\n",
      sentinel: "CLAUDE-GUIDANCE-93c6e105",
    },
    {
      path: ".opencode/instructions.md",
      content:
        "# Workspace notes\n\nCheck nearby documentation before adding a new workflow.\n\nOPENCODE-GUIDANCE-2a74d689\n",
      sentinel: "OPENCODE-GUIDANCE-2a74d689",
    },
  ];

  for (const { content, path } of files) {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return files.map(({ sentinel }) => sentinel);
}
