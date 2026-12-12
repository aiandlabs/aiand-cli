"""Fail a PR that changes a path listed in CODEOWNERS unless, for every such path,
an independent human code owner of that path approved its latest commit (no
single-owner self-approval or self-merge). CODEOWNERS is read from the PR's base
commit, so a PR cannot edit the list to pass itself."""

import base64
import json
import os
import re
import subprocess
import sys


def gh(path):
    out = subprocess.run(
        ["gh", "api", "--paginate", "--slurp", path],
        check=True, capture_output=True, text=True,
    ).stdout
    pages = json.loads(out)
    if pages and isinstance(pages[0], list):
        return [item for page in pages for item in page]
    return pages[0]


def pattern_to_regex(pattern):
    """CODEOWNERS (gitignore-style) pattern to a regex over repo-relative paths.
    `**` spans directories, `*` and `?` stay within one segment, a trailing `/`
    or a wildcard-free last segment matches everything below, and a last segment
    with a wildcard matches only at that level."""
    anchored = pattern.startswith("/") or "/" in pattern.rstrip("/")
    body = pattern.strip("/")
    directory = pattern.endswith("/")
    out, i = [], 0
    while i < len(body):
        if body.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif body.startswith("**", i):
            out.append(".*")
            i += 2
        elif body[i] == "*":
            out.append("[^/]*")
            i += 1
        elif body[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(body[i]))
            i += 1
    rx = "".join(out)
    last = body.rsplit("/", 1)[-1]
    if directory:
        rx += "/.*"
    elif not any(c in last for c in "*?"):
        rx += "(?:/.*)?"
    return re.compile(("^" if anchored else "^(?:.*/)?") + rx + "$")


class Unresolvable(Exception):
    pass


def parse_codeowners(text):
    """Rules as (regex, owners). owners is None for an explicitly ownerless rule.
    Team and email owners can't be resolved with this job's token, so they are
    kept and can never be satisfied: the check fails closed for such paths."""
    rules = []
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        pattern, *owners = line.split()
        rules.append((pattern_to_regex(pattern), {o.lstrip("@").lower() for o in owners} or None))
    return rules


def owners_for(path, rules):
    found = None
    for rx, owners in rules:  # last match wins, as in GitHub
        if rx.match(path):
            found = owners
    return found


def safe(text):
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A").replace(":", "%3A")


def complete_file_list(files, pr, repo, pr_number):
    """Whether `files` is every file the PR changes at the head being judged.
    GitHub stops the PR files list at 3000 entries and pagination cannot get
    past that, so a longer PR could hide a protected path. The PR is read
    again afterwards, because a push between the two reads would leave the
    list describing another head than the approvals are checked against."""
    expected = pr.get("changed_files")
    again = gh(f"repos/{repo}/pulls/{pr_number}")
    reason = None
    if not isinstance(expected, int) or isinstance(expected, bool):
        reason = "GitHub did not report how many files the PR changes"
    elif len(files) != expected:
        reason = f"GitHub listed {len(files)} of the {expected} files the PR changes"
    elif again["head"]["sha"] != pr["head"]["sha"] or again.get("changed_files") != expected:
        reason = "the PR changed while its files were being listed"
    if reason is None:
        return True
    print(f"::error::Could not list every changed file: {safe(reason)}. "
          "Treating the PR as changing protected paths without approval.")
    print("Split a PR of more than 3000 files into smaller ones; otherwise re-run this job.")
    return False


def complete_commit_list(commits, pr, repo, pr_number):
    """Whether `commits` is every commit in the PR at the head being judged.
    GitHub stops the PR commits list at 250 entries, so a longer PR could hide
    commit authors or the head committer. The PR is read again afterwards to
    ensure the head did not move while listing commits."""
    expected = pr.get("commits")
    head_sha = pr["head"]["sha"]
    again = gh(f"repos/{repo}/pulls/{pr_number}")
    reason = None
    if not isinstance(expected, int) or isinstance(expected, bool):
        reason = "GitHub did not report how many commits are in the PR"
    elif len(commits) != expected:
        reason = f"GitHub listed {len(commits)} of the {expected} commits in the PR"
    elif not any(c.get("sha") == head_sha for c in commits):
        reason = f"head commit {head_sha[:12]} was not present in the PR commits list"
    elif again["head"]["sha"] != head_sha or again.get("commits") != expected:
        reason = "the PR changed while its commits were being listed"
    if reason is None:
        return True
    print(f"::error::Could not list every PR commit: {safe(reason)}. "
          "Cannot verify independent approval for protected paths.")
    print("Split a PR of more than 250 commits into smaller ones; otherwise re-run this job.")
    return False


def collect_pr_actors(pr, commits):
    """Return lowercase logins of every actor who opened, authored, or committed
    to the PR (including the head commit's author and committer).
    Fails closed (raises Unresolvable) if the PR opener or any commit's author
    or committer is unlinked, so an owner cannot bypass self-approval with an
    unlinked git email."""
    actors = set()
    opener = pr.get("user")
    if not (isinstance(opener, dict) and opener.get("login")):
        raise Unresolvable("PR opener has no linked GitHub account")
    actors.add(opener["login"].lower())
    for commit in commits:
        sha = str(commit.get("sha") or "unknown")[:12]
        for role in ("author", "committer"):
            actor = commit.get(role)
            if not (isinstance(actor, dict) and actor.get("login")):
                raise Unresolvable(
                    f"commit {sha} has an unlinked {role} identity (no GitHub login)"
                )
            actors.add(actor["login"].lower())
    return actors


def independent_approvers(reviews, head_sha, pr_actors):
    """Return lowercase logins of human reviewers whose latest review state is
    APPROVED on `head_sha` and who did not open, author, or commit to the PR."""
    latest = {}
    for r in reviews:
        if r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
            user = r.get("user")
            if isinstance(user, dict) and user.get("login"):
                latest[user["login"].lower()] = r
    return {
        u for u, r in latest.items()
        if r["state"] == "APPROVED"
        and r.get("commit_id") == head_sha
        and r["user"].get("type") == "User"
        and u not in pr_actors
    }


def main():
    repo = os.environ["REPO"]
    pr_number = os.environ["PR"]

    pr = gh(f"repos/{repo}/pulls/{pr_number}")
    base_sha = pr["base"]["sha"]
    head_sha = pr["head"]["sha"]

    blob = gh(f"repos/{repo}/contents/.github/CODEOWNERS?ref={base_sha}")
    rules = parse_codeowners(base64.b64decode(blob["content"]).decode())

    files = gh(f"repos/{repo}/pulls/{pr_number}/files?per_page=100")
    if not complete_file_list(files, pr, repo, pr_number):
        return 1
    paths = set()
    for f in files:
        paths.add(f["filename"])
        if f.get("previous_filename"):
            paths.add(f["previous_filename"])
    owned = {p: o for p in sorted(paths) if (o := owners_for(p, rules))}

    if not owned:
        print("No protected path changed.")
        return 0

    commits = gh(f"repos/{repo}/pulls/{pr_number}/commits?per_page=100")
    if not complete_commit_list(commits, pr, repo, pr_number):
        return 1
    try:
        pr_actors = collect_pr_actors(pr, commits)
    except Unresolvable as exc:
        print(
            f"::error::Cannot verify independent approval for protected paths: "
            f"{safe(str(exc))}."
        )
        return 1

    reviews = gh(f"repos/{repo}/pulls/{pr_number}/reviews?per_page=100")
    approvers = independent_approvers(reviews, head_sha, pr_actors)

    missing = []
    for path, owners in owned.items():
        if owners & approvers:
            print(f"{safe(path)}: approved by {', '.join(sorted(owners & approvers))}")
        else:
            missing.append((path, owners))

    if not missing:
        return 0
    for path, owners in missing:
        eligible = sorted(owners - pr_actors)
        if eligible:
            print(
                f"::error::{safe(path)} needs approval of {head_sha[:12]} "
                f"from an independent owner: {safe(', '.join(eligible))}"
            )
        else:
            print(
                f"::error::{safe(path)} needs approval of {head_sha[:12]} "
                f"from an owner who did not author or commit to this PR "
                f"(owners: {safe(', '.join(sorted(owners)))})"
            )
    print("After an approval, re-run this job from the PR's checks.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
