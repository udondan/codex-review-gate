export const CODEX_BOT_ID = 199175422;
export const ACTIONS_BOT_ID = 41898282;
const SUMMARY_MARKER = '<!-- codex-pull-request-review-summary -->';
const RECEIPT_MARKER = '<!-- codex-review-receipt:v1 -->';

// This is Codex's observed GitHub summary format, not a public API contract.
// Unknown formats must keep merging blocked until this parser is updated.
export function completedReview(body) {
  if (!body?.startsWith(SUMMARY_MARKER)) return null;
  const rows = body.split('\n').filter((line) => line.includes('**Code Review**'));
  if (rows.length !== 1) return null;
  const match = rows[0].match(
    /^\|\s*📝 \*\*Code Review\*\*\s*\|\s*✅ \*\*Completed\*\* <relative-time datetime="([^"]+)">[^<]+<\/relative-time>\s*\|\s*`([0-9a-f]{7,40})`\s*\|[^|]*\|\s*$/,
  );
  if (!match) return null;
  const completedAt = Date.parse(match[1]);
  return Number.isFinite(completedAt) ? { commit: match[2], completedAt } : null;
}

// Codex's observed comment for a review without findings. Like the summary, it is
// no public API contract: an unknown format yields null and keeps merging blocked.
export function cleanReceipt(body) {
  if (!body?.startsWith(RECEIPT_MARKER)) return null;
  // The verdict must be the headline, so a receipt that lists findings never passes.
  const headline = body.slice(RECEIPT_MARKER.length).trim().split('\n')[0];
  if (!/^Codex Review: Didn't find any major issues\./.test(headline)) return null;
  const commits = [...body.matchAll(/^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`\s*$/gm)];
  return commits.length === 1 ? { commit: commits[0][1] } : null;
}

// Repository writers can edit someone else's comment. Verify its last editor too.
async function editedByCodexOnly(github, nodeId) {
  const { node } = await github.graphql(
    `query($id: ID!) {
      node(id: $id) {
        ... on IssueComment { editor { ... on Bot { databaseId } } }
      }
    }`,
    { id: nodeId },
  );
  return Boolean(node) && (node.editor === null || node.editor?.databaseId === CODEX_BOT_ID);
}

// Statuses belong to a commit, so two open PRs with the same head would share one.
async function duplicateDecision({ github, owner, repo, number, headSha, protectedBranches }) {
  const openPulls = await github.paginate(github.rest.pulls.list, {
    owner,
    repo,
    state: 'open',
    per_page: 100,
  });
  if (
    openPulls.some(
      (pull) =>
        pull.number !== number &&
        pull.head.sha === headSha &&
        protectedBranches.includes(pull.base.ref),
    )
  ) {
    return {
      state: 'pending',
      description: 'Another open PR uses this commit. Push a unique commit.',
    };
  }
  return null;
}

export async function reviewDecision({
  github,
  owner,
  repo,
  number,
  headSha,
  protectedBranches = ['main'],
  baseRef,
  acceptRebasedReviews = false,
}) {
  // Only a PR for the same target branch shares the status: each target branch has
  // its own context.
  const duplicate = await duplicateDecision({
    github,
    owner,
    repo,
    number,
    headSha,
    protectedBranches: baseRef === undefined ? protectedBranches : [baseRef],
  });
  if (duplicate) return duplicate;
  const events = await github.paginate(github.rest.issues.listEventsForTimeline, {
    owner,
    repo,
    issue_number: number,
    per_page: 100,
  });
  // The summary identifies a commit, not a base branch. A retargeted PR needs a
  // new PR/review rather than reusing evidence for its previous base-specific diff.
  if (
    events.some((event) =>
      ['base_ref_changed', 'automatic_base_change_succeeded'].includes(event.event),
    )
  ) {
    return {
      state: 'pending',
      description: 'Target branch changed. Open a new PR for a fresh Codex review.',
    };
  }
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: number,
    per_page: 100,
  });
  const summaries = comments.filter(
    (comment) => comment.user?.id === CODEX_BOT_ID && comment.body?.startsWith(SUMMARY_MARKER),
  );
  const waiting = {
    state: 'pending',
    reason: 'WAITING_FOR_REVIEW',
    description: 'Waiting for Codex to review this commit.',
  };
  if (summaries.length !== 1) return waiting;
  const summary = summaries[0];
  const review = completedReview(summary.body);
  if (!review) return waiting;
  const sameCommit = headSha.startsWith(review.commit);
  if (!sameCommit && !(acceptRebasedReviews && baseRef)) return waiting;

  if (!(await editedByCodexOnly(github, summary.node_id))) return waiting;
  // Resolve the abbreviation through GitHub instead of trusting a prefix match alone.
  const { data: commit } = await github.rest.repos.getCommit({ owner, repo, ref: review.commit });
  const reviewedSha = commit.sha;
  let rebased = false;
  if (reviewedSha !== headSha) {
    if (sameCommit || !acceptRebasedReviews || !baseRef) return waiting;
    // A rebase onto the target branch creates a new head commit with the same changes.
    // Accept the earlier review only if the PR's own changes are identical.
    const [reviewed, current] = await Promise.all([
      pullChanges({ github, owner, repo, baseRef, sha: reviewedSha }),
      pullChanges({ github, owner, repo, baseRef, sha: headSha }),
    ]);
    if (reviewed === null || current === null || reviewed !== current) {
      const marker = requestMarker(headSha);
      // Someone may already have asked for a review of the new head by hand.
      const { data: head } = await github.rest.repos.getCommit({ owner, repo, ref: headSha });
      const headDate = Date.parse(head.commit?.committer?.date ?? '');
      const requested = comments.some(
        (comment) =>
          comment.body?.includes(marker) ||
          (comment.user?.id !== CODEX_BOT_ID &&
            /@codex\s+review\b/i.test(comment.body ?? '') &&
            Number.isFinite(headDate) &&
            Date.parse(comment.created_at) >= headDate),
      );
      return {
        ...waiting,
        changed: true,
        requested,
        description: 'Changes differ from the reviewed commit. Waiting for a new Codex review.',
      };
    }
    rebased = true;
  }

  const requests = comments.filter(
    (comment) => comment.user?.id !== CODEX_BOT_ID && /@codex\s+review\b/i.test(comment.body ?? ''),
  );
  const [reviews, issueReactions, ...commentReactions] = await Promise.all([
    github.paginate(github.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number: number,
      per_page: 100,
    }),
    github.paginate(github.rest.reactions.listForIssue, {
      owner,
      repo,
      issue_number: number,
      per_page: 100,
    }),
    ...requests.map((comment) =>
      github.paginate(github.rest.reactions.listForIssueComment, {
        owner,
        repo,
        comment_id: comment.id,
        per_page: 100,
      }),
    ),
  ]);
  const reactions = [...issueReactions, ...commentReactions.flat()];
  const submitted = reviews.some(
    (item) =>
      item.user?.id === CODEX_BOT_ID &&
      item.commit_id === reviewedSha &&
      ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(item.state) &&
      item.submitted_at,
  );
  // Reactions have second precision and no commit ID. Only use a fresh thumbs-up
  // alongside the independently verified, completed summary for this exact commit.
  const thumbsUp = reactions.some(
    (item) =>
      item.user?.id === CODEX_BOT_ID &&
      item.content === '+1' &&
      Date.parse(item.created_at) >= Math.floor(review.completedAt / 1000) * 1000,
  );
  // Codex may instead post a receipt comment naming the reviewed commit.
  let receipt = false;
  if (!submitted && !thumbsUp) {
    for (const comment of comments) {
      const found = comment.user?.id === CODEX_BOT_ID ? cleanReceipt(comment.body) : null;
      if (!found || !reviewedSha.startsWith(found.commit)) continue;
      if (await editedByCodexOnly(github, comment.node_id)) {
        receipt = true;
        break;
      }
    }
  }
  if (!submitted && !thumbsUp && !receipt) return { ...waiting, retry: true };
  return {
    state: 'success',
    description: rebased
      ? 'Codex reviewed an earlier commit with the same changes. Review threads must be resolved.'
      : 'Codex reviewed this commit. All review threads must also be resolved.',
    target_url: summary.html_url,
  };
}

export const requestMarker = (sha) => `<!-- codex-review-gate: review requested for ${sha} -->`;

// The start status of a run. Its text differs from LEGACY_CHECKING, so a run only waits
// for or hands off to runs that follow the same coordination.
const CHECKING = 'Checking the Codex review of this commit.';
// The start status of earlier versions of the gate, which do not compare their decision
// with other runs. Such a run counts as running, never as a newer run to hand off to.
const LEGACY_CHECKING = 'Checking Codex review of this commit.';
// Published when a run withdraws a success and evaluates again. Unlike CHECKING, it
// does not mark the start of a run.
const RECHECKING = 'Checking the Codex review of this commit again.';
const waitMarkerDescription = (number) => `Codex review wait started (PR #${number}).`;
// Timer markers of any PR: PRs with the same head commit and target share the context.
const WAIT_MARKER = /^Codex review wait started \(PR #[0-9]+\)\.$/;
const STATUS_PAGE = 100;
// Skip successes depend on conditions that can change, such as a label.
const SKIP_DESCRIPTION = /^Codex review (not required for|skipped by label) /;
// How often a run evaluates again because another run published a different decision
// meanwhile. Runs that still disagree after that leave the check pending.
const MAX_CONFLICT_ROUNDS = 5;
const DISAGREEING = 'Overlapping gate runs disagree. Re-run this workflow.';
const RESTARTING = 'Overlapping gate runs keep starting. Re-run this workflow.';
// The pull_request_target actions that bring a new head. Only their run, or a manual run,
// requests a review, so that only one run per head commit can post the request.
const REQUESTING_ACTIONS = ['opened', 'reopened', 'synchronize'];

// The changes a PR head brings relative to its merge base with the target branch, in a
// form that survives a rebase: hunk line numbers are dropped, everything else is kept.
// Returns null when GitHub cannot show the full comparison, so callers fail closed.
export async function pullChanges({ github, owner, repo, baseRef, sha }) {
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${baseRef}...${sha}`,
    per_page: 100,
  });
  const files = data.files ?? [];
  if (files.length >= 300 || (data.total_commits ?? 0) > 250) return null;
  return JSON.stringify(
    files
      .map((file) => [
        file.filename,
        file.previous_filename ?? '',
        file.status,
        file.patch === undefined
          ? `blob:${file.sha}`
          : file.patch.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm, '@@'),
      ])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  );
}

// A GitHub-created status timestamp survives workflow cancellation/reruns and is
// scoped to this PR, commit (the status API ref), and target (the status context).
// Never infer review age from commit dates, comment edits, or an untrusted status.
// `readStatuses` reads the whole status history of the context and fails rather than
// return a read that statuses arriving meanwhile left incomplete.
async function waitStartedAt({ context, number, statusContext, readStatuses, publish, now }) {
  const { owner, repo } = context.repo;
  const description = waitMarkerDescription(number);
  const runPrefix = `${context.serverUrl}/${owner}/${repo}/actions/runs/`;
  const isMarker = (status) =>
    status.context === statusContext &&
    status.state === 'pending' &&
    status.description === description &&
    status.creator?.id === ACTIONS_BOT_ID &&
    status.target_url?.startsWith(runPrefix) &&
    /^[1-9][0-9]*$/.test(status.target_url.slice(runPrefix.length));
  const timestamp = (status) => {
    const value = Date.parse(status.created_at);
    if (!Number.isFinite(value) || value > now())
      throw new Error('Invalid GitHub timestamp for the review timeout clock.');
    return value;
  };
  const markers = (await readStatuses()).filter(isMarker);
  if (markers.length) return Math.min(...markers.map(timestamp));
  const response = await publish({ state: 'pending', description });
  if (!response) return null; // The PR moved or closed before the clock was recorded.
  if (!isMarker(response.data))
    throw new Error('Review timeouts require statuses created by the GitHub Actions token.');
  // Another run can record its clock after this one read the history. Every such marker
  // is older than this one, so a second read finds it, and the earliest marker sets the
  // deadline.
  const recorded = (await readStatuses()).filter(isMarker);
  return Math.min(timestamp(response.data), ...recorded.map(timestamp));
}

async function updateReviewStatus({
  github,
  context,
  core,
  number,
  protectedBranches,
  reviewTimeoutMinutes,
  skipAuthors = [],
  skipBranches = [],
  skipLabels = [],
  acceptRebasedReviews = false,
  requester = null,
  requestReview = false,
  now,
  sleep,
}) {
  const { owner, repo } = context.repo;
  const getPull = async () =>
    (await github.rest.pulls.get({ owner, repo, pull_number: number })).data;
  const pull = await getPull();
  if (pull.state !== 'open' || !protectedBranches.includes(pull.base.ref)) return;
  const headSha = pull.head.sha;
  const baseRef = pull.base.ref;
  const statusContext = `Codex review (${baseRef})`;
  const isCurrentPull = (latest) =>
    latest.state === 'open' && latest.head.sha === headSha && latest.base.ref === baseRef;
  const isCurrent = async () => isCurrentPull(await getPull());
  // Consumers opt in per author, branch or label, e.g. dependency bots whose PRs need no
  // Codex review. The author is GitHub's PR author identity, not a value taken from PR
  // content. Labels change at any time, so every evaluation reads them again.
  const skipDecision = (latest) => {
    const author = latest.user?.login ?? '';
    const headRef = latest.head.ref ?? '';
    // Only branches of this repository count: anyone can name a fork branch the same way.
    const sameRepo =
      latest.head.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase();
    const skipReason = skipAuthors.includes(author.toLowerCase())
      ? `PRs by ${author}`
      : sameRepo && skipBranches.some((pattern) => matchesBranch(pattern, headRef))
        ? `PRs from branch ${headRef}`
        : null;
    if (skipReason)
      return {
        skip: true,
        state: 'success',
        description: `Codex review not required for ${skipReason}.`,
      };
    const skipLabel = (latest.labels ?? [])
      .map((label) => label.name ?? '')
      .find((name) => skipLabels.includes(name.toLowerCase()));
    if (skipLabel)
      return {
        skip: true,
        state: 'success',
        description: `Codex review skipped by label ${skipLabel}.`,
      };
    return null;
  };
  const ownStatuses = new Set();
  // Writes whose response was lost: GitHub may have stored the status anyway, without
  // this run learning its id. A stored one is recognised by its content, and by an id
  // above the newest status this run compared before the write: an older status with
  // the same content is another run's. A newer one may be either, and counts as own,
  // fail-closed.
  const lostWrites = new Map();
  const writeKey = (status) => `${status.state}\n${status.description}\n${status.target_url}`;
  const isOwn = (status) =>
    ownStatuses.has(status.id) || status.id > (lostWrites.get(writeKey(status)) ?? Infinity);
  const publish = async (result) => {
    if (!(await isCurrent())) return null;
    const status = {
      state: result.state,
      description: result.description,
      target_url:
        result.target_url ?? `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`,
    };
    let response;
    try {
      response = await github.rest.repos.createCommitStatus({
        owner,
        repo,
        sha: headSha,
        // Statuses belong to a commit, not a PR. Different target branches need
        // distinct requirements because their reviewed diffs can differ.
        context: statusContext,
        ...status,
      });
    } catch (error) {
      const key = writeKey(status);
      lostWrites.set(key, Math.min(lostWrites.get(key) ?? Infinity, comparedUpTo));
      throw error;
    }
    if (response?.data?.id !== undefined) ownStatuses.add(response.data.id);
    return response;
  };
  // Runs of the workflow overlap: there is no concurrency group, because GitHub cancels
  // queued runs of a group and shows each cancelled run as a failed check. A run whose
  // evaluation started before another run published must not overwrite that newer
  // decision with one based on older data, so it evaluates again instead. GitHub has no
  // conditional status write, so this narrows the races between runs to the moment
  // between a check and the write that follows it; it cannot close them.
  //
  // GitHub lists a commit's statuses newest first, with increasing ids across all
  // contexts. The newest id of any context marks a point in time with one request.
  const newestStatusId = async () =>
    (await github.rest.repos.listCommitStatusesForRef({ owner, repo, ref: headSha, per_page: 1 }))
      .data[0]?.id ?? 0;
  // The statuses of this context newer than `floor`. Reading stops at the first page
  // that reaches `floor`, so a long status history costs few requests.
  const readStatusPage = async (page) =>
    (
      await github.rest.repos.listCommitStatusesForRef({
        owner,
        repo,
        ref: headSha,
        per_page: STATUS_PAGE,
        page,
      })
    ).data;
  const SHIFTING = 'The statuses of this commit keep changing while the gate reads them.';
  // A full page that reaches no older status than the pages before it was pushed back
  // by a page of new statuses. When that keeps happening, statuses arrive faster than
  // the scan reads them and it would not end. A long but stable history is read whole.
  const scanStatuses = async (floor) => {
    const statuses = [];
    let oldest = Infinity;
    let stalled = 0;
    for (let page = 1; ; page++) {
      const data = await readStatusPage(page);
      statuses.push(...data);
      if (data.length < STATUS_PAGE || data.some((status) => status.id <= floor))
        return { statuses, pages: page };
      const reached = Math.min(...data.map((status) => status.id));
      if (reached < oldest) {
        oldest = reached;
        stalled = 0;
      } else if (++stalled >= MAX_CONFLICT_ROUNDS) throw new Error(SHIFTING);
    }
  };
  const contextStatuses = async (floor) => {
    const all = [];
    let scan = await scanStatuses(floor);
    all.push(...scan.statuses);
    // Statuses published while later pages were read are inserted at the front and shift
    // the pages: entries can repeat, and the new ones are missed. Another scan down to
    // the newest status already read finds them, until a scan fits on one page.
    for (let rescans = 0; scan.pages > 1 && rescans < MAX_CONFLICT_ROUNDS; rescans++) {
      scan = await scanStatuses(Math.max(floor, ...all.map((status) => status.id)));
      all.push(...scan.statuses);
    }
    // Still shifting: what this run read may be incomplete, so it decides nothing on it.
    if (scan.pages > 1) throw new Error(SHIFTING);
    const seen = new Set();
    return all.filter(
      (status) =>
        status.context === statusContext &&
        status.id > floor &&
        !seen.has(status.id) &&
        seen.add(status.id),
    );
  };
  const newest = (statuses) => statuses.reduce((a, b) => (a === null || b.id > a.id ? b : a), null);
  // The check's latest status if it is newer than the start of this run. Every status
  // this run reacts to is.
  const latestSinceBaseline = async () => newest(await contextStatuses(baseline));
  // Every run starts with the CHECKING status and finishes with a decision of its own.
  const isRunning = (status) =>
    status.description === CHECKING ||
    status.description === RECHECKING ||
    status.description === LEGACY_CHECKING;
  const isDecision = (status) => !isRunning(status) && !WAIT_MARKER.test(status.description ?? '');
  const isStart = (status) =>
    status.description === CHECKING || status.description === LEGACY_CHECKING;
  const isOtherDecision = (status) => !isOwn(status) && isDecision(status);
  // Another run started since `since`: it evaluates newer data than this round.
  // A start status followed by a decision of another run counts as finished; that
  // decision is compared on its own. `read` is a read of the statuses down to `since`
  // or older, which saves a request. A run of an earlier version counts, too, unless
  // `currentOnly`: it publishes without comparing, so a success waits until it did.
  // `earlier` are start statuses an earlier read found, which stay candidates until a
  // later status ends them. Returns those start statuses, newest first.
  const startsSince = async (since, read, currentOnly = false, earlier = []) => {
    const statuses = (read ?? (await contextStatuses(since))).filter(
      (status) => status.id > since && !isOwn(status),
    );
    // For a handoff, a withdrawal of the same workflow run ends its start, too: that
    // run never publishes a start again, and if it is cancelled, no run would wait for
    // the review. A withdrawal of another run does not.
    const ends = (status, start) =>
      status.id > start.id &&
      (isDecision(status) ||
        (currentOnly &&
          status.description === RECHECKING &&
          status.target_url === start.target_url));
    const starts = new Map(earlier.map((start) => [start.id, start]));
    for (const status of statuses)
      if (currentOnly ? status.description === CHECKING : isStart(status))
        starts.set(status.id, status);
    return [...starts.values()]
      .filter((start) => !statuses.some((status) => ends(status, start)))
      .sort((a, b) => b.id - a.id);
  };
  const otherStartedSince = async (since, read) => (await startsSince(since, read)).length > 0;
  // Start statuses whose workflow run has finished. A cancelled run leaves its start
  // status behind without a decision. Kept by status, not by run: a rerun of the
  // workflow run keeps its run id and publishes a new start status.
  const finishedStarts = new Set();
  const runPrefix = `${context.serverUrl}/${owner}/${repo}/actions/runs/`;
  const isInProgress = async (status) => {
    const runId = status.target_url?.startsWith(runPrefix)
      ? status.target_url.slice(runPrefix.length)
      : '';
    if (!/^[1-9][0-9]*$/.test(runId) || finishedStarts.has(status.id)) return false;
    try {
      const { data } = await github.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
      // A queued run, such as a new attempt, may not start before the deadline.
      if (data.status === 'in_progress') return true;
      if (data.status === 'completed') finishedStarts.add(status.id);
    } catch (error) {
      core.info(`Cannot read the state of workflow run ${runId}: ${error.message}`);
    }
    return false;
  };
  // The id of this run's start status. Runs hand off in the order of their starts.
  let ownStart;
  // A newer run evaluates with fresher data and waits with the same timer, so a waiting
  // run stops when one started since `since`: overlapping runs do not all poll until
  // the wait expires. Only a start after this run's own counts, so two runs never hand
  // off to each other. A run without a start status of its own keeps waiting. A run of
  // an earlier version does not wait for the review, so this run never hands off to it.
  // Nor to a run that has finished, or whose state this run cannot read: a cancelled
  // run would leave the check pending.
  // Start statuses of newer runs that a handoff check found but did not hand off to,
  // such as a queued run: the later wait rounds read only newer statuses, so they are
  // checked again from here until a later status ends them.
  let handOffCandidates = [];
  const handOff = async (since, read) => {
    if (ownStart === undefined) return false;
    handOffCandidates = await startsSince(Math.max(since, ownStart), read, true, handOffCandidates);
    for (const start of handOffCandidates) {
      if (await isInProgress(start)) {
        core.info('A newer run of the gate waits for the review.');
        return true;
      }
    }
    return false;
  };
  // Decisions of other runs this run disagreed with. A failure of this run must not
  // leave such a success in place. They are kept by content: another run can publish
  // the same decision again.
  const disputed = new Set();
  const decisionKey = (status) => `${status.state}\n${status.description}`;
  // The newest status the last comparison read.
  let comparedUpTo = 0;
  // The newest decision of another run published after `since`, if it differs from
  // `decision`. Older decisions of that interval are superseded by it.
  const otherDecisionSince = async (since, decision, read) => {
    const statuses = read ?? (await contextStatuses(since));
    comparedUpTo = newest(statuses)?.id ?? since;
    const other = newest(statuses.filter(isOtherDecision));
    if (!other || (other.state === decision?.state && other.description === decision?.description))
      return null;
    if (decision) disputed.add(decisionKey(other));
    return other;
  };
  // A success this run disagrees with must not stay in place while it evaluates again,
  // which can wait for a review.
  // Only its own success or one it disputed: a newer success of another run that this
  // run has not compared yet stays, and the next evaluation compares it (`unexamined`).
  // Later rounds compare only statuses after their own start, which it is older than.
  let unexamined = null;
  const withdrawSuccess = async () => {
    const latest = await latestSinceBaseline();
    if (latest?.state !== 'success') return true;
    if (!(isOwn(latest) || disputed.has(decisionKey(latest)))) {
      unexamined = latest;
      return true;
    }
    return Boolean(await publish({ state: 'pending', description: RECHECKING }));
  };
  // When this run cannot finish, a decision another run published since this run
  // started stays in place while it is the check's latest status: it is at least as
  // fresh as anything this run read. So does the start status of another run: that run
  // still decides, and other runs wait for it while it is visible. Otherwise
  // `fallback` is published, fail-closed.
  // A success this run disputed is never kept. With `keepSuccess` false, no success is
  // kept: this run disagrees with it. A skip
  // success is never kept: its label may be gone, and this run cannot check that now.
  // A decision of another run that this run's own start, withdrawal or timer status
  // hides is published again, under the same terms.
  const yieldOrPublish = async (fallback, { keepSuccess = true } = {}) => {
    const statuses = await contextStatuses(baseline);
    const latest = newest(statuses);
    // Only a start status: a run that published RECHECKING may have been cancelled
    // before deciding, and nothing would replace it then.
    if (latest && !isOwn(latest) && isStart(latest)) return null;
    const keepable = (status) =>
      isOtherDecision(status) &&
      !(
        status.state === 'success' &&
        (!keepSuccess ||
          disputed.has(decisionKey(status)) ||
          SKIP_DESCRIPTION.test(status.description ?? ''))
      );
    if (latest && keepable(latest)) return null;
    if (latest && isOwn(latest) && !isDecision(latest)) {
      const hidden = newest(statuses.filter(isOtherDecision));
      const ownDecision = newest(statuses.filter((status) => isOwn(status) && isDecision(status)));
      if (hidden && keepable(hidden) && hidden.id > (ownDecision?.id ?? 0)) {
        const restored = await publish({
          state: hidden.state,
          description: hidden.description,
          target_url: hidden.target_url,
        });
        if (hidden.state !== 'success' || !restored) return restored;
        // A decision another run published between the read above and this write is
        // now hidden under the restored success, which it may reject; a run that started
        // or withdrew a success since evaluates newer data, and may be cancelled before it
        // decides. Fail closed then, and when this run cannot check that, too.
        const overwritten = await contextStatuses(latest.id).then(
          (newer) =>
            newer.some(
              (status) =>
                !isOwn(status) &&
                (isDecision(status) ? status.id < restored.data.id : isRunning(status)),
            ),
          () => true,
        );
        return overwritten ? publish(fallback) : restored;
      }
    }
    return publish(fallback);
  };
  // Another open PR with the same head commit and target branch shares this check's
  // status, so a skip of this PR would pass it, too. PRs for other targets have their
  // own context.
  const sharedStatus = () =>
    duplicateDecision({ github, owner, repo, number, headSha, protectedBranches: [baseRef] });
  // Whether a skip decision still holds: its conditions are unchanged and no other open
  // PR shares the status. null when the PR itself changed.
  const skipHolds = async (decision) => {
    const fresh = await getPull();
    if (!isCurrentPull(fresh)) return null;
    return skipDecision(fresh)?.description === decision.description && !(await sharedStatus());
  };
  const evaluate = () =>
    reviewDecision({
      github,
      owner,
      repo,
      number,
      headSha,
      protectedBranches,
      baseRef,
      acceptRebasedReviews,
    });
  // The newest status when this run started. Decisions of other runs after it are at
  // least as fresh as anything this run reads.
  let baseline;
  // This run's latest evaluated decision. When it blocks merging, a failure of this run
  // does not keep a success of another run either.
  let evaluated;
  try {
    let checking = false;
    let startedAt;
    let deliveryRetries = 0;
    let conflictRounds = 0;
    // Rounds repeated only because another run started: no run disagreed.
    let startRounds = 0;
    let snapshotRounds = 0;
    // A decision of another run this run left in place instead of its start status.
    let preserved = null;
    // Skip conditions that changed while this run checked them. When they keep changing,
    // the run stops skipping and evaluates the review instead.
    let skipChanges = 0;
    const skipping = () => skipChanges < MAX_CONFLICT_ROUNDS;
    // While waiting for a review or its delivery, the newest status already compared:
    // the next round compares everything after it, including what was published during
    // a sleep.
    let waitFloor;
    // A conflict means the runs disagree, or another run started with newer data.
    // Evaluate again, or give up fail-closed.
    const nextRound = async (startedOnly = false) => {
      const rounds = startedOnly ? ++startRounds : ++conflictRounds;
      if (rounds <= MAX_CONFLICT_ROUNDS) return withdrawSuccess();
      const description = startedOnly ? RESTARTING : DISAGREEING;
      // A newer decision of another run that blocks merging stays. A success does not:
      // this run still disagrees with it.
      if (await yieldOrPublish({ state: 'pending', description }, { keepSuccess: false }))
        core.info(description);
      return false;
    };
    for (;;) {
      // The baseline comes first: a decision another run publishes after the PR snapshot
      // below must count as newer than this round. So must a start: that run may read
      // the PR after this round does, and nothing tells when it did.
      const since = await newestStatusId();
      baseline ??= since;
      // Decisions published after the last comparison of the previous round, while the
      // run withdrew a success or started this round, are compared in this one, too.
      const compareFrom = checking ? Math.min(since, comparedUpTo || since) : since;
      const latest = await getPull();
      if (!isCurrentPull(latest)) return;
      let decision = skipping() ? skipDecision(latest) : null;
      // PRs that share the status must not pass by the skip of one of them. The
      // evaluation then reports the duplicate.
      if (decision && (await sharedStatus())) decision = null;
      if (!decision) {
        if (!checking) {
          // A decision another run published since this run started stays visible: the
          // start status would hide it, and a failure of this run then replaces it. One
          // newer than this round's PR snapshot needs a new snapshot first.
          const other = await otherDecisionSince(baseline);
          // Bounded: runs that keep publishing must not keep this one from finishing.
          if (other && other.id > since && ++snapshotRounds <= MAX_CONFLICT_ROUNDS) continue;
          if (!other) {
            const started = await publish({ state: 'pending', description: CHECKING });
            if (!started) return;
            ownStart = started.data?.id;
          }
          // A run that kept another decision in place has no start status. Other runs
          // never hand off to it, so it hands off to any run that starts after this round.
          ownStart ??= since;
          preserved = other;
          checking = true;
        }
        evaluated = decision = await evaluate();
        // The decision kept in place instead of the start status, and a success a
        // withdrawal left in place, are older than this round's comparisons. One this
        // evaluation disagrees with is disputed, and a success is withdrawn before the
        // run publishes or waits.
        const earlier = [preserved, unexamined].filter(Boolean);
        preserved = unexamined = null;
        const differs = earlier.filter(
          (status) =>
            status.state !== decision.state || status.description !== decision.description,
        );
        for (const status of differs) disputed.add(decisionKey(status));
        if (differs.length && !(await withdrawSuccess())) return;
      }
      if (decision.changed && requester && requestReview && !decision.requested) {
        // Only the runs of a few events ask (see runGate), so overlapping runs rarely both
        // ask. Evaluate once more right before asking: the review may have completed, or
        // someone may have asked meanwhile. GitHub cannot create a comment only if none
        // exists, so two runs that both pass this check still both ask.
        evaluated = decision = await evaluate();
        if (decision.changed && !decision.requested) {
          const fresh = await getPull();
          if (!isCurrentPull(fresh)) return;
          // A skip label added meanwhile: the next round publishes the skip instead.
          if (skipping() && skipDecision(fresh)) {
            skipChanges++;
            continue;
          }
          // Codex ignores review requests from bots, so this uses the consumer's user token.
          // The marker makes the request idempotent per head commit.
          await requester.rest.issues.createComment({
            owner,
            repo,
            issue_number: number,
            body: `@codex review\n\n${requestMarker(headSha)}`,
          });
          decision = {
            ...decision,
            requested: true,
            description: 'Changes differ from the reviewed commit. Requested a new Codex review.',
          };
        }
      }
      if (reviewTimeoutMinutes > 0 && decision.reason === 'WAITING_FOR_REVIEW') {
        if (startedAt === undefined) {
          // The timer marker can become the latest status, so it must not hide a
          // different decision of another run: checked before and after it, too.
          if (await otherDecisionSince(compareFrom, decision)) {
            checking = true;
            if (await nextRound()) continue;
            return;
          }
          startedAt = await waitStartedAt({
            context,
            number,
            statusContext,
            readStatuses: () => contextStatuses(0),
            publish,
            now,
          });
          if (startedAt === null) return;
          // One read for both checks: a wait polls for a long time, and every request
          // counts against the token's rate limit.
          const read = await contextStatuses(compareFrom);
          const other = await otherDecisionSince(compareFrom, decision, read);
          // Set before a retry, too: the later wait rounds compare from it.
          waitFloor = comparedUpTo;
          if (other) {
            checking = true;
            if (await nextRound()) continue;
            return;
          }
          // A run that started up to here is older than the floor of the later rounds.
          if (await handOff(since, read)) return;
        } else {
          // Every later wait round, too: a success another run published meanwhile must
          // not stay in place until the wait expires.
          const floor = waitFloor ?? compareFrom;
          const read = await contextStatuses(floor);
          const other = await otherDecisionSince(floor, decision, read);
          waitFloor = comparedUpTo;
          if (other) {
            checking = true;
            if (await nextRound()) continue;
            return;
          }
          if (await handOff(floor, read)) return;
        }
        const remaining = startedAt + reviewTimeoutMinutes * 60_000 - now();
        if (remaining > 0) {
          await sleep(Math.min(30_000, remaining));
          continue;
        }
        // This run's decision now: a failure after it keeps a success of another run.
        evaluated = decision = {
          state: 'success',
          description: `Review wait expired after ${reviewTimeoutMinutes} min; no verified Codex review.`,
        };
      } else if (decision.retry && deliveryRetries++ < 6) {
        // Preserve strict mode's short delivery grace period. Reactions have no
        // webhook and can arrive just after the completed-summary comment. Like a wait
        // round, every retry compares the decisions of other runs first.
        const other = await otherDecisionSince(waitFloor ?? compareFrom, decision);
        waitFloor = comparedUpTo;
        if (other) {
          checking = true;
          if (await nextRound()) continue;
          return;
        }
        await sleep(5000);
        continue;
      }
      if (decision.skip) {
        // Checked again right before the skip success is published.
        const holds = await skipHolds(decision);
        if (holds === null) return;
        if (!holds) {
          skipChanges++;
          continue;
        }
      }
      // Checked before and after publishing: the other run may publish in between. A
      // success also waits for a run that started since this round: its data is newer,
      // and until it decides, its start status must not be replaced by a stale success.
      const before = await otherDecisionSince(compareFrom, decision);
      if (before || (decision.state === 'success' && (await otherStartedSince(since)))) {
        checking = true;
        if (await nextRound(!before)) continue;
        return;
      }
      if (!(await publish(decision))) return;
      core.info(decision.description);
      if (decision.skip) {
        // And once more after: a label removed during the write must not leave it.
        const holds = await skipHolds(decision);
        if (holds === null) return;
        if (!holds) {
          checking = true;
          // This run now disagrees with that skip success, also when another run
          // published it.
          disputed.add(decisionKey(decision));
          if (!(await withdrawSuccess())) return;
          skipChanges++;
          continue;
        }
      }
      // A run that started during the write may stop before it decides, so a success
      // must not hide its start status either.
      const after = await otherDecisionSince(compareFrom, decision);
      if (!after && !(decision.state === 'success' && (await otherStartedSince(since)))) return;
      checking = true;
      if (!(await nextRound(!after))) return;
    }
  } catch (error) {
    const unable = {
      state: 'error',
      description: 'Unable to verify Codex review. Re-run this workflow.',
    };
    const attempt = () =>
      yieldOrPublish(unable, {
        keepSuccess: !evaluated || evaluated.state === 'success',
      }).then(
        () => true,
        () => false,
      );
    // A failed write may still have been stored, and another run may decide before the
    // retry: the retry reads the statuses again, too. If they cannot be read, the error
    // is published.
    const yielded = baseline !== undefined && ((await attempt()) || (await attempt()));
    if (!yielded) await publish(unable);
    throw error;
  }
}

export default async function runGate({
  github,
  context,
  core,
  protectedBranches = ['main'],
  reviewTimeoutMinutes = 0,
  skipAuthors = [],
  skipBranches = [],
  skipLabels = [],
  acceptRebasedReviews = false,
  requester = null,
  now = Date.now,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  reviewTimeoutMinutes = parseReviewTimeoutMinutes(String(reviewTimeoutMinutes));
  skipAuthors = parseSkipAuthors(Array.isArray(skipAuthors) ? skipAuthors.join(',') : skipAuthors);
  skipBranches = parseSkipBranches(
    Array.isArray(skipBranches) ? skipBranches.join(',') : skipBranches,
  );
  skipLabels = parseSkipLabels(Array.isArray(skipLabels) ? skipLabels.join('\n') : skipLabels);
  if (context.serverUrl !== 'https://github.com')
    throw new Error(
      'This action supports GitHub.com only; its Codex bot identity is GitHub.com-specific.',
    );
  const number = Number(
    context.payload.pull_request?.number ??
      context.payload.issue?.number ??
      context.payload.inputs?.pr,
  );
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new Error('A valid PR number is required.');
  const numbers = new Set([number]);
  // The run of the event that brought the head asks. So do the runs of the events that
  // end a state in which the push-event run could not ask: Codex completing its summary
  // (a review still running at the push hides whether the changes differ) and the
  // removal of a skip label (the push-event run published the skip).
  const requestsReview =
    context.payload.inputs?.pr !== undefined ||
    (context.payload.pull_request !== undefined &&
      REQUESTING_ACTIONS.includes(context.payload.action)) ||
    (context.payload.pull_request !== undefined &&
      context.payload.action === 'unlabeled' &&
      skipLabels.includes((context.payload.label?.name ?? '').toLowerCase())) ||
    (context.payload.comment?.user?.id === CODEX_BOT_ID &&
      ['created', 'edited'].includes(context.payload.action) &&
      completedReview(context.payload.comment.body) !== null);
  // A duplicate PR may have made another PR's shared status pending. Refresh the
  // original when the duplicate closes or moves to a different head commit.
  const sender = context.payload.sender?.login;
  // Only the events that can end the duplicate: it closes, moves to another commit or
  // to another base branch.
  const endsDuplicate =
    context.payload.pull_request !== undefined &&
    (['closed', 'synchronize'].includes(context.payload.action) ||
      (context.payload.action === 'edited' && context.payload.changes?.base !== undefined));
  // The head and target branch the event PR had before the event: only a PR with both
  // shared its status.
  const formerHead =
    context.payload.action === 'synchronize'
      ? context.payload.before
      : context.payload.pull_request?.head?.sha;
  const formerBase =
    context.payload.action === 'edited'
      ? context.payload.changes?.base?.ref?.from
      : context.payload.pull_request?.base?.ref;
  const requestingRefreshes = new Set();
  const affectedHeads = [context.payload.before, context.payload.pull_request?.head?.sha].filter(
    Boolean,
  );
  if (affectedHeads.length) {
    const pulls = await github.paginate(github.rest.pulls.list, {
      ...context.repo,
      state: 'open',
      per_page: 100,
    });
    for (const pull of pulls) {
      if (!affectedHeads.includes(pull.head.sha) || !protectedBranches.includes(pull.base.ref))
        continue;
      numbers.add(pull.number);
      // Whoever opens a PR with the same head can close it again. Only the refreshed
      // PR's own author makes its run ask for a review with the configured token.
      if (
        endsDuplicate &&
        pull.number !== context.payload.pull_request.number &&
        pull.head.sha === formerHead &&
        pull.base.ref === formerBase &&
        sender !== undefined &&
        pull.user?.login === sender
      )
        requestingRefreshes.add(pull.number);
    }
  }
  const results = await Promise.allSettled(
    [...numbers].map((pr) =>
      updateReviewStatus({
        github,
        context,
        core,
        number: pr,
        protectedBranches,
        reviewTimeoutMinutes,
        skipAuthors,
        skipBranches,
        skipLabels,
        acceptRebasedReviews,
        requester,
        // A PR refreshed because its duplicate closed or moved was blocked by that
        // duplicate when its own push came, so its push-event run could not ask.
        requestReview: pr === number ? requestsReview : requestingRefreshes.has(pr),
        now,
        sleep,
      }),
    ),
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

// Accept literal branch names, separated by commas or newlines. No glob matching.
export function parseBranches(value = 'main') {
  const branches = [
    ...new Set(
      value
        .split(/[\r\n,]+/)
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
  if (!branches.length || branches.some((name) => /[\s*?\[\]\\]/.test(name)))
    throw new Error(
      'protected-branches must contain literal branch names, separated by commas or newlines.',
    );
  return branches;
}

// Bound polling so consumers can give the job a predictable timeout/billing limit.
export function parseReviewTimeoutMinutes(value = '0') {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) > 60)
    throw new Error('review-timeout-minutes must be an integer from 0 to 60 (0 disables timeout).');
  return Number(value);
}

// Exact GitHub logins, separated by commas or newlines, e.g. renovate[bot]. Matching is
// case-insensitive like GitHub logins. Empty (the default) skips no one.
export function parseSkipAuthors(value = '') {
  const authors = [
    ...new Set(
      value
        .split(/[\r\n,]+/)
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (authors.some((name) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\[bot\])?$/.test(name)))
    throw new Error(
      'skip-authors must contain literal GitHub logins (e.g. renovate[bot]), separated by commas or newlines.',
    );
  return authors;
}

// Head branch names of this repository, separated by commas or newlines, e.g. the branch
// release-please opens its release PRs from. * matches any characters, as release-please
// appends --components--<name> depending on its configuration. Empty skips no branch.
export function parseSkipBranches(value = '') {
  const branches = [
    ...new Set(
      value
        .split(/[\r\n,]+/)
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
  if (branches.some((name) => /[\s?\[\]\\]/.test(name) || /^\*+$/.test(name)))
    throw new Error(
      'skip-branches must contain branch names with * as the only wildcard, separated by commas or newlines, and no pattern that matches every branch.',
    );
  return branches;
}

// Whether a head branch matches a skip-branches pattern: exact, or with * matching any characters.
export function matchesBranch(pattern, ref) {
  if (!pattern.includes('*')) return pattern === ref;
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`).test(ref);
}

// Label names, one per line or separated by commas, matched case-insensitively like GitHub
// labels. Empty skips no label. Spaces inside a name are kept.
export function parseSkipLabels(value = '') {
  const labels = [
    ...new Set(
      value
        .split(/[\r\n,]+/)
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (labels.some((name) => name.length > 50))
    throw new Error('skip-labels must contain label names of at most 50 characters.');
  return labels;
}

export function parseBoolean(name, value = 'false') {
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false' || normalized === '') return false;
  throw new Error(`${name} must be true or false.`);
}
