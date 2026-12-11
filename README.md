# Codex Review Gate

Make a completed Codex review of the latest PR commit a required GitHub status.

An independent, MIT-licensed community GitHub Action. It reads the review evidence produced by Codex's GitHub integration and publishes `Codex review (<target branch>)`. Use GitHub's **Require conversation resolution** setting alongside it to block merging while review threads remain unresolved.

The gate works on GitHub.com and has no connection to your application's language, framework, dependencies or test runner. Codex must already be configured to review your repository; this action checks reviews and requests one only when `review-request-token` is set (see [Rebased pull requests](#rebased-pull-requests)).

## Install

1. Copy [`examples/codex-review.yml`](examples/codex-review.yml) to `.github/workflows/codex-review.yml` in your repository's default branch.
2. Set `protected-branches` to your literal target branch names, for example:

   ```yaml
   - uses: lakshyashastri/codex-review-gate@v0.2.0
     with:
       protected-branches: |
         main
         develop
       pull-request-number: ${{ inputs.pr }}
   ```

3. Open a PR against a configured branch so the action publishes its status. The status can be pending while you configure protection.
4. In that branch's protection rule or ruleset, require `Codex review (main)` (or the exact corresponding branch name), select **GitHub Actions** as its expected source, and enable **Require conversation resolution**. Keep your CI requirements enabled too. For example, `develop` needs `Codex review (develop)`; requiring one branch's status on another branch will block it indefinitely.

The example workflow includes the necessary triggers, permissions and manual rerun input. A `uses` step alone does not configure them. Install the workflow on the default branch so comment events and manual dispatch can reach it. Protect that branch and review changes to this workflow as trusted infrastructure.

For an immutable installation, replace the release tag with its full commit SHA from [the release](https://github.com/lakshyashastri/codex-review-gate/releases). There is no installation or checkout step in the gate job.

### Inputs

| Input                    | Default               | Purpose                                                                                                  |
| ------------------------ | --------------------- | -------------------------------------------------------------------------------------------------------- |
| `protected-branches`     | `main`                | Exact branch names, separated by commas or newlines. No wildcards.                                       |
| `review-timeout-minutes` | `0` (strict)          | Optionally pass without a verified review after 1–60 minutes. Requires the default GitHub Actions token. |
| `skip-authors`           | empty                 | GitHub logins whose PRs need no Codex review, e.g. `renovate[bot]`. See below.                           |
| `skip-branches`          | empty                 | Head branches of this repository whose PRs need no Codex review. `*` matches any characters. See below.  |
| `skip-labels`            | empty                 | Labels that let a single PR pass without a Codex review. See below.                                      |
| `accept-rebased-reviews` | `false`               | Accept a review of an earlier commit when the PR's changes are unchanged. See below.                     |
| `review-request-token`   | empty                 | User token that requests a new review when the changes differ. See below.                                |
| `pull-request-number`    | Inferred from event   | Explicit PR number for a manual run. The example supplies its `pr` input.                                |
| `github-token`           | `${{ github.token }}` | Repository token with the permissions below. The default GitHub Actions token is sufficient.             |

```yaml
permissions:
  actions: read
  contents: read
  issues: read
  pull-requests: read
  statuses: write
```

The merge requirement is the **commit status** named `Codex review (<branch>)`, not the workflow job named “Update Codex review status”. A successful workflow run can still leave that commit status pending while Codex reviews the PR.

## Skipping authors

Dependency bots such as Renovate or Dependabot often open most PRs, and reviewing them with Codex is rarely useful. Codex also ignores `@codex review` requests posted by bots. List their logins to let their PRs pass immediately:

```yaml
- uses: lakshyashastri/codex-review-gate@v0.2.0
  with:
    protected-branches: main
    skip-authors: |
      renovate[bot]
      dependabot[bot]
```

The status succeeds with “Codex review not required for PRs by renovate[bot].” Matching uses the PR author's GitHub login, exact and case-insensitive, without wildcards. It is not affected by PR titles, bodies or branch names.

**A skipped author is a review bypass for the whole PR.** The gate does not check who pushed later commits to that PR. Only list accounts whose PRs you would merge without a Codex review, and keep your other required checks enabled.

### Skipping branches

Release PRs are often opened with a personal token, so their author is a maintainer and cannot be skipped by login. List their head branches instead:

```yaml
skip-branches: release-please--branches--main*
```

Depending on its configuration, release-please appends `--components--<name>` to the branch name, e.g. `release-please--branches--main--components--my-package`. `*` matches any characters, including `/`; it is the only wildcard, and a pattern of only `*` is rejected. Names without `*` match exactly.

Only branches of the repository itself match. A PR from a fork never matches, even with the same branch name. The same bypass warning applies: anyone who can push a matching branch can merge without a Codex review, so keep patterns narrow.

### Skipping by label

To let a single PR pass without a Codex review, add a label to it:

```yaml
skip-labels: skip-codex-review
```

Label names match case-insensitively, like GitHub labels. Add `labeled` and `unlabeled` to the `pull_request_target` types (the example workflow does), so adding or removing the label updates the status right away. Removing the label makes the PR wait for a review again.

Only people with triage or write access can label PRs, so outside contributors cannot skip the review themselves. Anyone who can label can bypass it, though.

## Rebased pull requests

Rebasing a PR onto its target branch creates a new head commit, so a strict gate needs a fresh Codex review after every rebase, even when the PR's own changes are the same. With `accept-rebased-reviews: true`, the gate compares the changes of the reviewed commit and of the current head, each against its merge base with the target branch. If they are identical apart from shifted line numbers, the earlier review counts: “Codex reviewed an earlier commit with the same changes.”

If the changes differ, for example after resolving a conflict, the PR waits for a new review. Set `review-request-token` to a user token (for example a fine-grained personal access token with pull request write access, stored as a secret) and the gate comments `@codex review` once per head commit. Only the run of the push that brought the head (`opened`, `reopened` or `synchronize`), the run of Codex completing its review summary, the run of removing a skip label, the run that refreshes a PR after its author closed its duplicate or moved it to another commit or base branch, or a manual run posts the request, so most overlapping runs do not ask. The summary run covers a push made while the previous review was still running: whether the changes differ is only known once that review completes. The label run covers a push made while a skip label was set, and the refresh a push made while a duplicate PR blocked the head. Each run checks again right before asking, but two of these runs can still overlap and both ask. A bot token does not work, because Codex ignores requests from bots. No request is made when someone already asked for a review after the head commit.

```yaml
accept-rebased-reviews: true
review-request-token: ${{ secrets.CODEX_REVIEW_REQUEST_TOKEN }}
```

Codex does not see how the unchanged PR interacts with new commits on the target branch. Keep your tests required.

## Optional review timeout

Strict verification remains the default. To stop waiting indefinitely for Codex, opt in:

```yaml
timeout-minutes: 15 # Job timeout must exceed the configured review wait.
steps:
  - uses: lakshyashastri/codex-review-gate@v0.2.0
    with:
      protected-branches: main
      review-timeout-minutes: '12'
```

Keep all the triggers and permissions from the complete example workflow. The action polls every 30 seconds during the wait; no scheduled workflow is needed. It can pass earlier when the normal review evidence arrives. This consumes GitHub Actions runner time while waiting. Workflow queueing and API latency mean twelve minutes is a review waiting period, not an exact guarantee measured from the push.

The clock starts when the gate first records that it is waiting for a review of this PR's current commit and target branch. A pending commit status records the start using GitHub's timestamp. Reruns, workflow cancellation and summary edits reuse that clock. A new head commit starts a new clock; enabling the option on an existing PR also starts fresh unless this marker already exists. Commit author dates and older unmarked pending statuses cannot backdate it. Use the default `github-token`: timeout markers must be authored by GitHub Actions' verified bot (numeric account ID `41898282`) and link to a workflow run in this repository.

**A timeout is a review bypass, not evidence of approval.** After twelve minutes without verifiable completion, the status succeeds with “Review wait expired after 12 min; no verified Codex review.” This includes Codex being slow or rate-limited and a missing/stale/unrecognized summary. API errors, invalid timer evidence, duplicate open PRs sharing the commit, and retargeted PRs still do not pass through the timeout.

Keep **Require conversation resolution** enabled. Existing and late-arriving unresolved threads still block merging through GitHub's native protection, even after this status passes. A review can arrive after the PR has already been merged; the timeout deliberately accepts that possibility. All other required CI checks remain independent.

If a workflow is canceled and no replacement runs, or exceeds its job timeout, the status can remain pending. Rerun the workflow to resume the persisted wait. Set `review-timeout-minutes: '0'` to restore strict verification and rerun affected PRs; existing successful statuses are not automatically revoked by changing configuration.

## What counts as completed in strict verification

All of the following must hold:

- Exactly one summary comment was authored by Codex's GitHub.com bot (numeric account ID `199175422`). Its last editor must also be that bot, or it must never have been edited.
- Its **Code Review** row has the recognized **Completed** format and a valid completion timestamp.
- The reviewed commit abbreviation resolves through GitHub to the exact current PR head commit.
- Either Codex submitted a `COMMENTED`, `APPROVED` or `CHANGES_REQUESTED` review for that exact commit, or Codex left a fresh 👍 on the PR body or an `@codex review` request comment, or Codex posted a review receipt comment (`<!-- codex-review-receipt:v1 -->`, "Didn't find any major issues") whose **Reviewed commit** is that commit and whose last editor is that bot, or which was never edited. A reaction counts only alongside the independently verified completed summary, and must be at or after completion to GitHub's second precision.

A 👀 reaction, a human's 👍, a stale summary or an old review is insufficient. The gate checks the head and target branch again before publishing success. Closed PRs and unconfigured target branches are skipped.

The optional timeout above is a separate path to success; it does not change these review-evidence rules. A completed review **with findings** satisfies review completion. GitHub's conversation-resolution requirement separately blocks unresolved review threads, including outdated ones. Resolving a thread acknowledges the finding; this gate does not verify that the code fixes it or judge whether a dismissal is justified. Pushed fixes need a review of the new commit.

## Limits and troubleshooting

This is a lightweight merge gate, not an absolute per-PR lock:

- **Shared commit statuses.** GitHub associates statuses with commits. A second PR reusing an approved commit can briefly inherit success before its workflow runs. The action blocks a PR when another open PR for the same target branch uses its head commit, because both share that branch's status, and refreshes related statuses when duplicates move or close, but concurrent runs can still overwrite shared statuses. Keep open PRs on distinct commits. If a refresh is missed, rerun the workflow for the affected PR.
- **Overlapping runs.** The example workflow has no concurrency group: GitHub would cancel queued runs of the group and show each cancelled run as a failed check. Runs for the same PR can overlap instead. Before and after publishing, a run compares its decision with the newest decision another run published since it started, and evaluates again rather than overwriting a different one. Each evaluation reads the skip conditions, including labels, again. A skip success is checked against the current labels and open PRs right before and right after it is published, and withdrawn if it no longer holds. A PR whose head commit another open PR for the same target branch uses is never skipped, because both share the status. If the skip conditions keep changing while a run checks them, the run stops skipping after five changes and evaluates the review instead. A success also waits for a run that started since, before and after it is published: the run evaluates again with that newer data first. Such rounds do not count as disagreement; after five of them the run gives up with "Overlapping gate runs keep starting", unless the start status of the newer run is still the latest status, which then stays. A success the run disagrees with, even when another run publishes it again, is replaced by the pending status "Checking the Codex review of this commit again." before the next evaluation; a newer success it has not compared yet stays until the next round compares it. If other runs keep publishing, a run takes a new snapshot at most five times and then evaluates with the one it has. When a run fails, or the runs still disagree after five rounds, a newer decision or start status of another run stays if it is still the latest status (a withdrawal, "Checking the Codex review of this commit again.", does not: that run may have been cancelled before it decided again) and the run can still read the status history; otherwise the check shows an error, or stays pending with "Overlapping gate runs disagree", and you rerun the workflow. A decision of another run that the failing run's own status covers is published again; when that is a success and another run decided, started or withdrew a success meanwhile, or the run cannot check that, the check shows the error instead. A success is not kept when the runs disagree, and a failing run never keeps a success it disagreed with, a success while its own evaluation blocks merging, a skip success of another run, or a status it wrote itself when the response to that write was lost. With a review timeout, the timer status is checked against other runs' decisions the same way, before and after it is published, and so is every round of the wait and every retry of the strict delivery grace period, so a success another run publishes meanwhile is withdrawn. The runs read only the newest statuses of the commit, so a long status history costs few API requests. If statuses keep arriving faster than a run can read them, the run shows an error instead of deciding on an incomplete read. GitHub cannot publish a status only if no other run has published one since, so a short window between a check and the write that follows it remains: a run can still briefly show a decision that another run has just replaced. With a review timeout, a waiting run stops when a newer run starts, which waits for the same deadline instead, so overlapping runs do not all poll the API until the wait expires. A run hands off only to a run whose workflow run GitHub still reports as in progress (this needs `actions: read`; without it, or when GitHub cannot report the run, the run keeps waiting itself), that started after its own start and has not withdrawn a success since (a run still queued at one check is checked again in the next round), and never to a run of an earlier version of the gate, whose start status reads "Checking Codex review of this commit." and which does not compare its decision with other runs. If the newer run is cancelled after the handoff, before it decides, the check stays pending until you rerun the workflow, which keeps the original deadline. A success still waits for such a run until it decides, so the success is published after it. When two runs record the timer at the same time, both wait for the earlier one. Runs of an earlier version of the gate do not compare their decisions with other runs, so one that is still running after you upgrade can overwrite a newer decision: let such runs finish, or cancel them, before you remove the concurrency group from your workflow.
- **Retargeted PRs.** Codex's summary identifies a commit, not the reviewed base branch. Any recorded target-branch change blocks the PR, even if a later review completes. Open a new PR against the intended target.
- **Observed summary format.** The parser uses Codex's observed Markdown output, not a stable public completion API. Unknown or changed formats remain pending in strict mode until the parser is updated. With a review timeout enabled, they can pass once its wait expires. API failures always produce an error status instead of success.
- **Reaction delivery.** Codex's comment creation/edits trigger checks. Reactions have no dedicated workflow trigger; the action waits up to 30 seconds for a submitted review, 👍 or review receipt after a completed summary appears. If it arrives later in strict mode, run **Codex review gate** from Actions with the PR number. With a timeout enabled, the action continues checking during its configured wait.
- **Automatic reviews.** If pushing new code has not started a review, request one using your Codex integration, for example by commenting `@codex review`.
- **Permissions and policy.** Actions and the required token permissions must be allowed by your repository or organization. GitHub Enterprise Server is unsupported because the verified bot identity is GitHub.com-specific. Merge queues are not supported by the supplied workflow.

When debugging a pending status, follow its details link, inspect the summary's reviewed commit, and check the above conditions. Avoid editing the bot's summary yourself.

## Security model

The gate reads PR metadata and writes commit statuses. It never executes PR source code. The example uses `pull_request_target` for PR events and `issue_comment` for Codex summary updates, with no checkout, artifact download, cache restore or package installation in the privileged job. Keep application builds and tests in separate jobs with their own permissions.

The composite action uses a pinned `actions/github-script` release to provide GitHub's API client. Configuration is passed through environment variables, not interpolated into executable JavaScript. Review text and reactions are treated as data; authorship, editor identity and full commit identity are verified through GitHub.

See GitHub's [composite action documentation](https://docs.github.com/en/actions/tutorials/create-actions/create-a-composite-action) and [pull_request_target security guidance](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).

## Development

Use Node 24 and npm:

```sh
npm ci --ignore-scripts
npm run verify
```

`npm run verify` runs formatting checks and tests, matching CI. Tests use synthetic GitHub API responses and cover summary parsing, bot identity, stale evidence, branch configuration, event handling, status publication, API failures, timeout boundaries, durable clocks across reruns, head changes and the composite action's entry point. No application server, database or credentials are needed for local tests.

Keep the parser conservative: add representative, sanitized fixtures when Codex's format changes, and prove that stale or ambiguous evidence remains blocked. Publish a new versioned release for behavior changes.

## License

[MIT](LICENSE). This project is independently maintained and is not an official OpenAI or GitHub product.
