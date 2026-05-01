---
description: Fetch new SonarQube issues for the current PR and fix them
---

You are running the **/sonar-fix** workflow. Your job is to fetch every NEW
SonarQube issue introduced by the current pull request, fix them all in code,
then commit and push the fixes so the existing PR is updated.

Current branch: !`git rev-parse --abbrev-ref HEAD`
Current PR (gh): !`gh pr view --json number,title,headRefName,url 2>/dev/null || echo "PR not detected via gh CLI"`
Working tree status: !`git status --short`

Optional argument forwarded by the user: `$ARGUMENTS`
(If non-empty, treat it as a PR number to override auto-detection.)

## Steps

1. **Fetch all issues.** Call the `sonar_pr_issues` tool with NO `severities`
   filter. If `$ARGUMENTS` is a number, pass it as the `pr` argument.
   Otherwise call with no arguments and let it auto-detect from the current
   branch.

2. **Triage.** Look at the JSON returned (`total`, `bySeverity`, `byRule`,
   `issues[]`). Print a short summary to the user:
   - total count
   - breakdown by severity
   - link to the Sonar issues page (`sonarUrl`)
   If `total` is 0, congratulate the user and stop. Do NOT make any changes.

3. **Ask which severities to fix.** Use the `question` tool to ask the user
   which severities to fix in this run. Show the per-severity counts in
   each option label so the choice is informed. Use these options
   (multiple-select, `multiple: true`):
   - `BLOCKER` (count) — pre-select if any exist
   - `CRITICAL` (count) — pre-select / mark as `(Recommended)`
   - `MAJOR` (count) — pre-select / mark as `(Recommended)`
   - `MINOR` (count)
   - `INFO` (count)

   The DEFAULT and recommended set is **CRITICAL + MAJOR** (plus BLOCKER if
   any are present — those are strictly more severe and shouldn't be
   skipped). Phrase the question so it's clear those are the recommended
   defaults; the user can deselect or add MINOR/INFO.

   Skip severities that have a count of 0 — don't show them as options.

   If after the answer the selected set is empty, stop politely; nothing
   to do.

4. **Filter.** Reduce the in-memory issue list to only the issues whose
   `severity` is in the user's chosen set. Print: "Fixing N issues
   (severities: ...)". Note: do NOT re-call `sonar_pr_issues` — filter the
   list you already have.

5. **Plan.** Use the TodoWrite tool to create one todo per issue (or per
   file when many issues share a file). Group issues by file to minimize
   edits.

6. **Fix.** For each issue:
   - Read the file at the reported `file:line`.
   - Understand the rule (`rule` field, e.g. `typescript:S1854`) and the
     `message`. If a rule is unfamiliar, infer the fix from the message and
     surrounding code; do not invent behavior changes.
   - Apply the minimal, safe fix using the Edit tool. Preserve existing
     behavior and style. Do not disable the rule unless the user explicitly
     asks you to.
   - Mark the todo complete.

7. **Verify.** Run the project's lint/test/build commands if they exist
   (check `package.json` scripts, `Makefile`, etc.). Fix any regressions
   you introduce. Do NOT skip this step.

8. **Commit & push.** Stage the changes, commit with a clear message such
   as `fix: address SonarQube issues on PR #<num>` (mention the severities
   fixed), and push to the current branch so the PR updates automatically.
   Follow the repo's existing commit style if obvious from `git log`.

9. **Report.** Print a final summary:
   - issues fixed (count, broken down by severity)
   - severities the user chose to skip in this run (count by severity)
   - any issues you intentionally skipped within the chosen severities
     (with reason)
   - the commit SHA and PR URL

## Rules

- NEVER disable, suppress (`// NOSONAR`, `@SuppressWarnings`, etc.) or
  exclude an issue to make it go away. Real fixes only. If a rule is a false
  positive, leave it untouched and list it in the final report.
- NEVER change behavior beyond what the rule requires.
- If the Sonar tool errors (missing env vars, auth failure, no PR found),
  surface the error verbatim and stop. Do not guess credentials.
- Do not amend or force-push. Always create a new commit on top.
