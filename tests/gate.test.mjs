import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { compileFunction, constants } from 'node:vm';
import runGate, {
  CODEX_BOT_ID,
  ACTIONS_BOT_ID,
  completedReview,
  reviewDecision,
  parseBranches,
  parseReviewTimeoutMinutes,
  parseSkipAuthors,
  parseSkipBranches,
  matchesBranch,
  parseSkipLabels,
  parseBoolean,
  requestMarker,
} from '../src/gate.mjs';

const HEAD = '2db9380083cb439a58d3e9b0b9631bbfb50394e4';
const OTHER_HEAD = 'aa59380083cb439a58d3e9b0b9631bbfb50394e4';
const COMPLETED_AT = '2026-09-14T21:09:46.383544Z';
const ROW = `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="${COMPLETED_AT}">${COMPLETED_AT}</relative-time> | \`2db9380\` | PR opened |`;
const BODY = `<!-- codex-pull-request-review-summary -->

## Codex Review Summary

This comment shows the latest Codex review activity on this pull request.

| Review | Status | Commit | Review trigger |
| --- | --- | --- | --- |
${ROW}
`;
const BOT = { id: CODEX_BOT_ID, login: 'chatgpt-codex-connector[bot]' };
const SUMMARY = {
  node_id: 'summary-node',
  user: BOT,
  body: BODY,
  html_url: 'https://github.com/example/game/pull/3#issuecomment-1',
};
const THUMB = {
  user: { ...BOT, type: 'User' },
  content: '+1',
  created_at: '2026-09-14T21:09:49Z',
};
const REVIEW = {
  user: BOT,
  commit_id: HEAD,
  state: 'COMMENTED',
  submitted_at: '2026-09-14T21:09:47Z',
};
const RECEIPT = {
  node_id: 'receipt-node',
  user: BOT,
  body: `<!-- codex-review-receipt:v1 -->

Codex Review: Didn't find any major issues. Delightful!

**Reviewed commit:** \`2db9380083\`

<details> <summary>ℹ️ About Codex in GitHub</summary>
</details>`,
};
const PULL = { state: 'open', base: { ref: 'dev' }, head: { sha: HEAD } };
const REVIEW_REQUEST = { id: 91, user: { id: 123 }, body: '@codex review' };

function setup({
  comments = [SUMMARY],
  reviews = [],
  reactions = [THUMB],
  commentReactions = [],
  openPulls = [],
  protectedBranches = ['dev', 'main'],
  reviewTimeoutMinutes = 0,
  skipAuthors = [],
  skipBranches = [],
  skipLabels = [],
  pull = PULL,
  now = Date.now,
  sleep,
  statusHistory = [],
} = {}) {
  const api = {
    openPulls: vi.fn().mockResolvedValue(openPulls),
    timeline: vi.fn().mockResolvedValue([]),
    comments: vi.fn().mockResolvedValue(comments),
    reviews: vi.fn().mockResolvedValue(reviews),
    reactions: vi.fn().mockResolvedValue(reactions),
    commentReactions: vi.fn().mockResolvedValue(commentReactions),
    commit: vi.fn().mockResolvedValue({ data: { sha: HEAD } }),
    pull: vi.fn().mockResolvedValue({ data: pull }),
    workflowRun: vi.fn().mockResolvedValue({ data: { status: 'in_progress' } }),
    // Like GitHub: newest first, one page at a time.
    statuses: vi.fn().mockImplementation(({ ref, page = 1, per_page = 30 }) =>
      Promise.resolve({
        data: statusHistory
          .filter((status) => status.sha === ref)
          .sort((a, b) => b.id - a.id)
          .slice((page - 1) * per_page, page * per_page),
      }),
    ),
    status: vi.fn().mockImplementation((status) => {
      const data = {
        // Like GitHub, a new status gets a higher id than every earlier one.
        id: Math.max(999, ...statusHistory.map((entry) => entry.id)) + 1,
        ...status,
        creator: { id: ACTIONS_BOT_ID },
        created_at: new Date(now()).toISOString(),
      };
      statusHistory.push(data);
      return Promise.resolve({ data });
    }),
  };
  const github = {
    // Like Octokit: reads page after page until one is not full.
    paginate: vi.fn(async (method, options) => {
      const first = await method(options);
      if (Array.isArray(first)) return first;
      const all = [...first.data];
      for (let page = 2, { data } = first; data.length === (options.per_page ?? 30); page++) {
        ({ data } = await method({ ...options, page }));
        all.push(...data);
      }
      return all;
    }),
    graphql: vi.fn().mockResolvedValue({ node: { editor: { databaseId: CODEX_BOT_ID } } }),
    rest: {
      actions: { getWorkflowRun: api.workflowRun },
      issues: { listComments: api.comments, listEventsForTimeline: api.timeline },
      pulls: { list: api.openPulls, listReviews: api.reviews, get: api.pull },
      reactions: { listForIssue: api.reactions, listForIssueComment: api.commentReactions },
      repos: {
        getCommit: api.commit,
        createCommitStatus: api.status,
        listCommitStatusesForRef: api.statuses,
      },
    },
  };
  const context = {
    repo: { owner: 'example', repo: 'game' },
    payload: { pull_request: { number: 3 } },
    serverUrl: 'https://github.com',
    runId: 123,
  };
  return {
    api,
    github,
    context,
    decision: () =>
      reviewDecision({ github, ...context.repo, number: 3, headSha: HEAD, protectedBranches }),
    run: () =>
      runGate({
        github,
        context,
        core: { info: vi.fn() },
        protectedBranches,
        reviewTimeoutMinutes,
        skipAuthors,
        skipBranches,
        skipLabels,
        now,
        sleep,
      }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Codex summary format', () => {
  it('reads the observed completed-review summary and its reviewed commit', () => {
    expect(completedReview(BODY)).toEqual({
      commit: '2db9380',
      completedAt: Date.parse(COMPLETED_AT),
    });
  });

  it.each([
    ['running', BODY.replace('✅ **Completed**', '🔄 **Running** since')],
    ['failed', BODY.replace('✅ **Completed**', '❌ **Failed**')],
    ['unknown format', BODY.replace('✅ **Completed**', 'Done')],
    ['missing marker', BODY.replace('<!-- codex-pull-request-review-summary -->', '')],
    ['invalid timestamp', BODY.replaceAll(COMPLETED_AT, 'not-a-time')],
    ['invalid commit', BODY.replace('`2db9380`', '`refs/heads/dev`')],
    ['duplicate review rows', `${BODY}\n${ROW}`],
    ['competing running row', `${BODY}\n${ROW.replace('✅ **Completed**', '🔄 **Running**')}`],
    ['empty content', undefined],
  ])('does not interpret %s as review completion', (_name, body) => {
    expect(completedReview(body)).toBeNull();
  });
});

describe('review evidence', () => {
  it.each(['dev', 'main'])(
    'blocks a duplicate open PR using this commit against %s',
    async (base) => {
      const fixture = setup({ openPulls: [{ ...PULL, number: 4, base: { ref: base } }] });
      expect(await fixture.decision()).toMatchObject({
        state: 'pending',
        description: expect.stringContaining('Another open PR'),
      });
    },
  );

  it.each([
    ['the current PR', { ...PULL, number: 3 }],
    ['another commit', { ...PULL, number: 4, head: { sha: OTHER_HEAD } }],
    ['an unprotected target', { ...PULL, number: 4, base: { ref: 'experiment' } }],
  ])('does not confuse %s with a conflicting duplicate', async (_name, pull) => {
    expect(await setup({ openPulls: [pull] }).decision()).toMatchObject({ state: 'success' });
  });

  it.each(['base_ref_changed', 'automatic_base_change_succeeded'])(
    'blocks reuse of a review after a %s event, even with current-head review evidence',
    async (event) => {
      const fixture = setup({ reviews: [REVIEW] });
      fixture.api.timeline.mockResolvedValue([{ event }]);
      expect(await fixture.decision()).toMatchObject({
        state: 'pending',
        description: expect.stringContaining('Open a new PR'),
      });
    },
  );

  it('allows an unchanged target despite unrelated PR activity', async () => {
    const fixture = setup();
    fixture.api.timeline.mockResolvedValue([{ event: 'labeled' }, { event: 'commented' }]);
    expect(await fixture.decision()).toMatchObject({ state: 'success' });
  });

  it('accepts a fresh thumbs-up from the verified bot, even when REST calls it a User', async () => {
    expect(await setup().decision()).toMatchObject({ state: 'success' });
  });

  it('accepts a fresh Codex thumbs-up on the manual review request without a PR-body reaction', async () => {
    const fixture = setup({
      comments: [SUMMARY, REVIEW_REQUEST],
      reactions: [],
      commentReactions: [THUMB],
    });
    expect(await fixture.decision()).toMatchObject({ state: 'success' });
    expect(fixture.api.commentReactions).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: REVIEW_REQUEST.id }),
    );
  });

  it.each([
    ['stale', { ...THUMB, created_at: '2026-09-14T21:09:45Z' }],
    ["another user's", { ...THUMB, user: { id: 123 } }],
  ])('rejects %s thumbs-up on the manual review request', async (_name, reaction) => {
    const fixture = setup({
      comments: [SUMMARY, REVIEW_REQUEST],
      reactions: [],
      commentReactions: [reaction],
    });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('does not accept thumbs-up from unrelated discussion comments', async () => {
    const fixture = setup({
      comments: [SUMMARY, { ...REVIEW_REQUEST, body: 'Please review this UI.' }],
      reactions: [],
      commentReactions: [THUMB],
    });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
    expect(fixture.api.commentReactions).not.toHaveBeenCalled();
  });

  it.each(['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'])(
    'accepts a current-head submitted %s review; native thread protection handles findings',
    async (state) => {
      const fixture = setup({ reviews: [{ ...REVIEW, state }], reactions: [] });
      expect(await fixture.decision()).toMatchObject({ state: 'success' });
    },
  );

  it.each([
    ['an old review', { ...REVIEW, commit_id: OTHER_HEAD }],
    ['a human review', { ...REVIEW, user: { id: 123 } }],
    ['an unsubmitted review', { ...REVIEW, submitted_at: null }],
    ['a pending review', { ...REVIEW, state: 'PENDING' }],
    ['a dismissed review', { ...REVIEW, state: 'DISMISSED' }],
  ])('keeps merging blocked with only %s', async (_name, review) => {
    expect(await setup({ reviews: [review], reactions: [] }).decision()).toMatchObject({
      state: 'pending',
    });
  });

  it.each([
    ['a stale thumbs-up', { ...THUMB, created_at: '2026-09-14T21:09:45Z' }],
    ['a human thumbs-up', { ...THUMB, user: { ...BOT, id: 123 } }],
    ['an eyes reaction', { ...THUMB, content: 'eyes' }],
    ['an invalid reaction timestamp', { ...THUMB, created_at: 'invalid' }],
  ])('keeps merging blocked with only %s', async (_name, reaction) => {
    expect(await setup({ reactions: [reaction] }).decision()).toMatchObject({ state: 'pending' });
  });

  it('requires a unique authenticated summary, even when a valid review exists', async () => {
    for (const comments of [[], [{ ...SUMMARY, user: { ...BOT, id: 123 } }], [SUMMARY, SUMMARY]]) {
      const fixture = setup({ comments, reviews: [REVIEW] });
      expect(await fixture.decision()).toMatchObject({ state: 'pending' });
    }
  });

  it('rejects an earlier-head summary even when the PR still has a thumbs-up', async () => {
    const fixture = setup({
      comments: [{ ...SUMMARY, body: BODY.replace('`2db9380`', '`aa59380`') }],
    });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('rejects a summary edited by a human', async () => {
    const fixture = setup();
    fixture.github.graphql.mockResolvedValue({ node: { editor: {} } });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('allows a bot-authored summary that has never been edited', async () => {
    const fixture = setup();
    fixture.github.graphql.mockResolvedValue({ node: { editor: null } });
    expect(await fixture.decision()).toMatchObject({ state: 'success' });
  });

  it('accepts a clean-review receipt from Codex for the reviewed commit', async () => {
    const fixture = setup({ comments: [SUMMARY, RECEIPT], reactions: [] });
    expect(await fixture.decision()).toMatchObject({ state: 'success' });
    expect(fixture.github.graphql).toHaveBeenCalledWith(expect.any(String), {
      id: RECEIPT.node_id,
    });
  });

  it.each([
    ['for another commit', { ...RECEIPT, body: RECEIPT.body.replace('2db9380083', 'aa59380083') }],
    ['by another user', { ...RECEIPT, user: { ...BOT, id: 123 } }],
    ['with findings', { ...RECEIPT, body: RECEIPT.body.replace("Didn't find", 'Found') }],
    [
      'listing findings before the clean phrase',
      {
        ...RECEIPT,
        body: RECEIPT.body.replace(
          'Codex Review:',
          'Codex Review: Found 1 issue.\n\nCodex Review:',
        ),
      },
    ],
    ['without its marker', { ...RECEIPT, body: RECEIPT.body.replace('receipt:v1', 'receipt:v2') }],
    [
      'naming two commits',
      { ...RECEIPT, body: `${RECEIPT.body}\n**Reviewed commit:** \`2db9380083\`` },
    ],
  ])('keeps merging blocked with only a receipt %s', async (_name, receipt) => {
    const fixture = setup({ comments: [SUMMARY, receipt], reactions: [] });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('rejects a receipt edited by someone else', async () => {
    const fixture = setup({ comments: [SUMMARY, RECEIPT], reactions: [] });
    fixture.github.graphql.mockImplementation((_query, { id }) =>
      Promise.resolve({
        node: { editor: id === RECEIPT.node_id ? {} : { databaseId: CODEX_BOT_ID } },
      }),
    );
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('does not trust a matching prefix when GitHub resolves it to another full commit', async () => {
    const fixture = setup();
    fixture.api.commit.mockResolvedValue({ data: { sha: `${HEAD.slice(0, -1)}5` } });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('fails closed when the abbreviated commit is ambiguous', async () => {
    const fixture = setup();
    fixture.api.commit.mockRejectedValue(new Error('Ambiguous commit'));
    await expect(fixture.decision()).rejects.toThrow('Ambiguous commit');
  });
});

describe('publishing the merge requirement', () => {
  it.each(['closed', 'synchronize', 'edited'])(
    'restores the original PR after a duplicate is %s',
    async (action) => {
      const original = { ...PULL, number: 3 };
      const duplicate = {
        ...PULL,
        number: 4,
        state: action === 'closed' ? 'closed' : 'open',
        head: { sha: action === 'synchronize' ? OTHER_HEAD : HEAD },
        base: { ref: action === 'edited' ? 'feature' : 'dev' },
      };
      const fixture = setup({
        openPulls: action === 'closed' ? [original] : [original, duplicate],
      });
      fixture.context.payload = { action, before: HEAD, pull_request: duplicate };
      fixture.api.pull.mockImplementation(({ pull_number }) =>
        Promise.resolve({ data: pull_number === 3 ? original : duplicate }),
      );
      await fixture.run();
      const statuses = fixture.api.status.mock.calls.map(([status]) => status);
      expect(statuses).toContainEqual(expect.objectContaining({ sha: HEAD, state: 'success' }));
      if (action === 'synchronize') {
        expect(statuses).toContainEqual(
          expect.objectContaining({ sha: OTHER_HEAD, state: 'pending' }),
        );
        expect(statuses).not.toContainEqual(
          expect.objectContaining({ sha: OTHER_HEAD, state: 'success' }),
        );
      }
    },
  );

  it('uses distinct requirements for the same commit against dev and main', async () => {
    const dev = setup();
    const main = setup();
    main.context.payload.pull_request.number = 4;
    main.api.pull.mockResolvedValue({ data: { ...PULL, base: { ref: 'main' } } });
    await dev.run();
    await main.run();
    const successfulStatus = (fixture) =>
      fixture.api.status.mock.calls
        .map(([status]) => status)
        .find(({ state }) => state === 'success');
    expect(successfulStatus(dev)).toMatchObject({ sha: HEAD, context: 'Codex review (dev)' });
    expect(successfulStatus(main)).toMatchObject({ sha: HEAD, context: 'Codex review (main)' });
    expect(main.api.timeline).toHaveBeenCalledWith(expect.objectContaining({ issue_number: 4 }));
  });

  it('publishes pending before success, with both statuses attached to the reviewed full SHA', async () => {
    const fixture = setup();
    await fixture.run();
    expect(fixture.api.status.mock.calls.map(([status]) => [status.sha, status.state])).toEqual([
      [HEAD, 'pending'],
      [HEAD, 'success'],
    ]);
  });

  it('never publishes success if a new commit arrives during review verification', async () => {
    const fixture = setup();
    fixture.api.pull
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValue({ data: { ...PULL, head: { sha: OTHER_HEAD } } });
    await fixture.run();
    expect(fixture.api.status.mock.calls.map(([status]) => status.state)).toEqual(['pending']);
  });

  it('does not publish success if the PR closes during verification', async () => {
    const fixture = setup();
    fixture.api.pull
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValue({ data: { ...PULL, state: 'closed' } });
    await fixture.run();
    expect(fixture.api.status.mock.calls.map(([status]) => status.state)).toEqual(['pending']);
  });

  it('never publishes success if the target changes while the commit stays the same', async () => {
    const fixture = setup();
    fixture.api.pull
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValueOnce({ data: PULL })
      .mockResolvedValue({ data: { ...PULL, base: { ref: 'main' } } });
    await fixture.run();
    expect(fixture.api.status.mock.calls.map(([status]) => [status.context, status.state])).toEqual(
      [['Codex review (dev)', 'pending']],
    );
  });

  it.each([
    'openPulls',
    'timeline',
    'comments',
    'commit',
    'reviews',
    'reactions',
    'commentReactions',
    'graphql',
  ])('keeps merging blocked if the %s API fails', async (endpoint) => {
    const fixture = setup({ comments: [SUMMARY, REVIEW_REQUEST] });
    const method = endpoint === 'graphql' ? fixture.github.graphql : fixture.api[endpoint];
    method.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(fixture.api.status.mock.calls.map(([status]) => status.state)).toEqual([
      'pending',
      'error',
    ]);
  });

  it('allows a short delivery delay between completion summary and thumbs-up', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    fixture.api.reactions.mockResolvedValueOnce([]).mockResolvedValue([THUMB]);
    const run = fixture.run();
    await vi.runAllTimersAsync();
    await run;
    expect(fixture.api.status.mock.calls.map(([status]) => status.state)).toEqual([
      'pending',
      'success',
    ]);
  });

  it('remains pending after the bounded wait if no completion outcome arrives', async () => {
    vi.useFakeTimers();
    const fixture = setup({ reactions: [] });
    const run = fixture.run();
    await vi.runAllTimersAsync();
    await run;
    expect(fixture.api.status.mock.calls.map(([status]) => status.state)).toEqual([
      'pending',
      'pending',
    ]);
  });
});

describe('overlapping runs', () => {
  const otherRun = (overrides = {}) => ({
    id: 5000,
    sha: HEAD,
    context: 'Codex review (dev)',
    state: 'success',
    description: 'Codex reviewed this commit. All review threads must also be resolved.',
    ...overrides,
  });
  const states = (fixture) =>
    fixture.api.status.mock.calls.map(([status]) => [status.state, status.description]);
  const WAITING = 'Waiting for Codex to review this commit.';
  const CHECKING = 'Checking the Codex review of this commit.';
  const RECHECKING = 'Checking the Codex review of this commit again.';
  // The run read the statuses again after publishing this decision, to compare it with
  // the decisions of other runs. A run that does not compare never does.
  const comparedAfter = (fixture, description) => {
    const index = fixture.api.status.mock.calls.findIndex(
      ([status]) => status.description === description,
    );
    const published = fixture.api.status.mock.invocationCallOrder[index];
    return Math.max(...fixture.api.statuses.mock.invocationCallOrder) > published;
  };
  // The ids of the statuses that the reads after publishing `description` returned.
  const readAfter = async (fixture, description) => {
    const index = fixture.api.status.mock.calls.findIndex(
      ([status]) => status.description === description,
    );
    const published = fixture.api.status.mock.invocationCallOrder[index];
    const { invocationCallOrder, results } = fixture.api.statuses.mock;
    const reads = await Promise.all(
      results.filter((_, i) => invocationCallOrder[i] > published).map((result) => result.value),
    );
    return reads.flatMap((read) => (Array.isArray(read) ? read : read.data)).map((s) => s.id);
  };
  const REVIEWED = 'Codex reviewed this commit. All review threads must also be resolved.';

  it('evaluates again instead of overwriting a decision published during its evaluation', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments
      .mockImplementationOnce(async () => {
        statusHistory.push(otherRun());
        return [];
      })
      .mockResolvedValue([SUMMARY]);
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      // The other run's success, which this run disagreed with, is withdrawn first.
      ['pending', RECHECKING],
      ['success', REVIEWED],
    ]);
  });

  it('evaluates again when another run publishes right after its own decision', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockResolvedValueOnce([]).mockResolvedValue([SUMMARY]);
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.description === WAITING) statusHistory.push(otherRun({ id: 9000 }));
      return response;
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
      ['pending', RECHECKING],
      ['success', REVIEWED],
    ]);
  });

  it('publishes once when the other run reached the same decision', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun());
      return [SUMMARY];
    });
    await fixture.run();
    // One evaluation: the run read the other run's success after its own and took it
    // for the same decision, not for a different one that needs another round.
    expect(await readAfter(fixture, REVIEWED)).toContain(5000);
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
  });

  it.each([
    ['the start status', { state: 'pending', description: CHECKING }],
    ['the timer marker', { state: 'pending', description: 'Codex review wait started (PR #3).' }],
    ['a status for another target', { context: 'Codex review (main)' }],
  ])('ignores %s of another run', async (_label, overrides) => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun(overrides));
      return [];
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
    ]);
  });

  it('ignores a decision another run published before this evaluation', async () => {
    const fixture = setup({ statusHistory: [otherRun({ id: 1 })], comments: [] });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
    ]);
    expect(comparedAfter(fixture, WAITING)).toBe(true);
  });

  it('leaves the check pending when the runs keep disagreeing', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    // The other run keeps publishing a success, which every round withdraws.
    fixture.api.comments.mockImplementation(async () => {
      statusHistory.push(otherRun({ id: Math.max(...statusHistory.map((s) => s.id)) + 1 }));
      return [];
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(6);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ...Array(5).fill(['pending', RECHECKING]),
      ['pending', 'Overlapping gate runs disagree. Re-run this workflow.'],
    ]);
  });

  it('withdraws a skip success when the label is gone and another run decided otherwise', async () => {
    const statusHistory = [];
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    fixture.api.pull.mockResolvedValue({ data: labelled });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.state === 'success') {
        // The label is removed and the run of that event publishes its decision.
        fixture.api.pull.mockResolvedValue({ data: PULL });
        statusHistory.push(otherRun({ id: 9000, state: 'pending', description: WAITING }));
      }
      return response;
    });
    await fixture.run();
    // The other run's pending decision is newer than the skip success and stays.
    expect(states(fixture)).toEqual([
      ['success', 'Codex review skipped by label skip-codex.'],
      ['pending', WAITING],
    ]);
  });

  it('sees a decision published right after it read the skip label', async () => {
    const statusHistory = [];
    const skipped = 'Codex review skipped by label skip-codex.';
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    let reads = 0;
    fixture.api.pull.mockImplementation(async () => {
      if (++reads < 2) return { data: labelled };
      if (reads === 2)
        // Another run publishes right after this snapshot, and the label is removed.
        statusHistory.push(otherRun({ state: 'pending', description: WAITING }));
      // The check right before the skip still sees the label: only the comparison with
      // the other run's decision stops the skip.
      return { data: reads <= 3 ? labelled : PULL };
    });
    await fixture.run();
    expect(states(fixture)).not.toContainEqual(['success', skipped]);
    // The first round chose the skip and checked the label right before publishing it:
    // the review is evaluated only after that third read of the PR.
    expect(fixture.api.pull).toHaveBeenCalledTimes(5);
    expect(fixture.api.comments.mock.invocationCallOrder[0]).toBeGreaterThan(
      fixture.api.pull.mock.invocationCallOrder[2],
    );
    // The next round evaluates the review.
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending', description: WAITING }),
    );
  });

  it('reads the skip label again when it evaluates again', async () => {
    const statusHistory = [];
    const skipped = 'Codex review skipped by label skip-codex.';
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    fixture.api.comments.mockImplementationOnce(async () => {
      fixture.api.pull.mockResolvedValue({ data: { ...PULL, labels: [{ name: 'skip-codex' }] } });
      statusHistory.push(otherRun({ description: skipped }));
      return [];
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', RECHECKING],
      ['success', skipped],
    ]);
  });

  it('does not replace a newer decision with an error', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun());
      throw new Error('API unavailable');
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([['pending', CHECKING]]);
  });

  it('publishes the error when its own decision already replaced the newer one', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      if (status.state === 'success') {
        // Another run publishes between the check and this run's success, and the
        // check after publishing fails once.
        statusHistory.push(otherRun({ id: 1000.5, state: 'pending', description: WAITING }));
        fixture.api.statuses.mockRejectedValueOnce(new Error('API unavailable'));
      }
      return publish(status);
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('publishes the error when it cannot check for a newer decision', async () => {
    const fixture = setup();
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    fixture.api.statuses
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [] })
      .mockRejectedValue(new Error('down'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    // The evaluation failed, and the status reads of the failure path and of its retry
    // could not check for a newer decision.
    expect(fixture.api.comments).toHaveBeenCalled();
    expect(fixture.api.statuses).toHaveBeenCalledTimes(4);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'error' }),
    );
  });

  it('keeps a decision published before its start status when it then fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    let reads = 0;
    fixture.api.pull.mockImplementation(async () => {
      // Another run decides right after this run read its baseline.
      if (++reads === 2) statusHistory.push(otherRun());
      return { data: PULL };
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([]);
  });

  it('keeps the decision it evaluated again for when the next round fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    const duplicate = 'Another open PR uses this commit. Push a unique commit.';
    fixture.api.comments
      .mockImplementationOnce(async () => {
        statusHistory.push(otherRun({ state: 'pending', description: duplicate }));
        return [];
      })
      .mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([['pending', CHECKING]]);
  });

  it('keeps a newer pending decision when the runs keep disagreeing', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    const duplicate = 'Another open PR uses this commit. Push a unique commit.';
    fixture.api.comments.mockImplementation(async () => {
      statusHistory.push(
        otherRun({
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          state: 'pending',
          description: duplicate,
        }),
      );
      return [];
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(6);
    expect(states(fixture)).toEqual([['pending', CHECKING]]);
  });

  it('does not keep a success it disagreed with when withdrawing it fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    const read = fixture.api.statuses.getMockImplementation();
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun());
      // The conflict check reads the statuses; the read to withdraw the success fails.
      fixture.api.statuses
        .mockImplementationOnce(read)
        .mockRejectedValueOnce(new Error('API unavailable'));
      return [];
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('does not keep a success of another run when its own decision blocks and it fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun());
      // The conflict check after this evaluation fails; the next read works again.
      fixture.api.statuses.mockRejectedValueOnce(new Error('API unavailable'));
      return [];
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('evaluates again before a success when another run started meanwhile', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun({ state: 'pending', description: CHECKING }));
      return [SUMMARY];
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(2);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
  });

  it('withdraws a success it disputed when another run publishes it again', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    const read = fixture.api.statuses.getMockImplementation();
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun());
      fixture.api.statuses.mockImplementationOnce(read).mockImplementationOnce(async (options) => {
        statusHistory.push(otherRun({ id: 6000 }));
        return read(options);
      });
      return [];
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
  });

  it('keeps a newer success of another run it has not compared yet', async () => {
    const statusHistory = [];
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, skipLabels: ['skip-codex'], pull: labelled });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.description === 'Codex review skipped by label skip-codex.') {
        // The label is removed and another run publishes its review success.
        fixture.api.pull.mockResolvedValue({ data: PULL });
        statusHistory.push(otherRun({ id: 6000 }));
      }
      return response;
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['success', 'Codex review skipped by label skip-codex.'],
      ['success', REVIEWED],
    ]);
  });

  it('finishes when other runs keep publishing before each of its snapshots', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.pull.mockImplementation(async () => {
      statusHistory.push(otherRun({ id: Math.max(0, ...statusHistory.map((s) => s.id)) + 1 }));
      return { data: PULL };
    });
    await fixture.run();
    // Six snapshots (the first and five new ones), then the reads before its write.
    expect(fixture.api.pull).toHaveBeenCalledTimes(8);
    expect(states(fixture)).toEqual([['success', REVIEWED]]);
  });

  it('does not keep a skip success of another run when it fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherRun({ description: 'Codex review skipped by label skip-codex.' }));
      throw new Error('API unavailable');
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('does not publish a skip success when a PR with the same head opens right before', async () => {
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ comments: [], skipLabels: ['skip-codex'], pull: labelled });
    fixture.api.openPulls
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ number: 4, head: { sha: HEAD }, base: { ref: 'dev' } }]);
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', 'Another open PR uses this commit. Push a unique commit.'],
    ]);
  });

  it('withdraws its skip success when the label is removed while it publishes', async () => {
    const statusHistory = [];
    const skipped = 'Codex review skipped by label skip-codex.';
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    fixture.api.pull.mockResolvedValue({ data: labelled });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      if (status.state === 'success') fixture.api.pull.mockResolvedValue({ data: PULL });
      return publish(status);
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['success', skipped],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
  });

  it('withdraws the same skip success of another run once the label is gone', async () => {
    const statusHistory = [];
    const skipped = 'Codex review skipped by label skip-codex.';
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    fixture.api.pull.mockResolvedValue({ data: labelled });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.state === 'success') {
        // Another run publishes the same skip success, then the label is removed.
        statusHistory.push(
          otherRun({ id: Math.max(...statusHistory.map((s) => s.id)) + 1, description: skipped }),
        );
        fixture.api.pull.mockResolvedValue({ data: PULL });
      }
      return response;
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['success', skipped],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
  });

  it('evaluates again when another run starts while it publishes a success', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    // The review disappears for the second evaluation: a stale result would pass.
    fixture.api.comments.mockResolvedValueOnce([SUMMARY]).mockResolvedValue([]);
    const publish = fixture.api.status.getMockImplementation();
    let started = false;
    fixture.api.status.mockImplementation(async (status) => {
      // Right before the write, after the check that precedes it.
      if (status.state === 'success' && !started) {
        started = true;
        statusHistory.push(
          otherRun({
            id: Math.max(...statusHistory.map((s) => s.id)) + 1,
            state: 'pending',
            description: CHECKING,
          }),
        );
      }
      return publish(status);
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(2);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
  });

  it('finds a decision when statuses keep arriving while it reads pages', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    const read = fixture.api.statuses.getMockImplementation();
    fixture.api.comments.mockImplementationOnce(async () => {
      const top = Math.max(...statusHistory.map((s) => s.id));
      for (let i = 1; i <= 150; i++)
        statusHistory.push({ id: top + i, sha: HEAD, context: 'ci', state: 'success' });
      const ci = (id) => ({ id, sha: HEAD, context: 'ci', state: 'success' });
      const bursts = new Set();
      fixture.api.statuses.mockImplementation(async (options) => {
        // Two bursts while one read pages: the decision is among the newest page of
        // the first burst, which the second burst pushes past the first page.
        if (options.page === 2 && !bursts.has(2)) {
          bursts.add(2);
          for (let i = 151; i <= 200; i++) statusHistory.push(ci(top + i));
          statusHistory.push(otherRun({ id: top + 201 }));
          for (let i = 202; i <= 300; i++) statusHistory.push(ci(top + i));
        }
        if (options.page === 3 && !bursts.has(3)) {
          bursts.add(3);
          for (let i = 301; i <= 400; i++) statusHistory.push(ci(top + i));
        }
        return read(options);
      });
      return [];
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
  });

  it('does not wait for a run that started and agreed', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      const top = Math.max(...statusHistory.map((s) => s.id));
      statusHistory.push(
        otherRun({ id: top + 1, state: 'pending', description: CHECKING }),
        otherRun({ id: top + 2 }),
      );
      return [SUMMARY];
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
  });

  it('finds a decision published while it reads later status pages', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    const read = fixture.api.statuses.getMockImplementation();
    fixture.api.comments.mockImplementationOnce(async () => {
      const top = Math.max(...statusHistory.map((s) => s.id));
      for (let i = 1; i <= 150; i++)
        statusHistory.push({ id: top + i, sha: HEAD, context: 'ci', state: 'success' });
      let inserted = false;
      fixture.api.statuses.mockImplementation(async (options) => {
        if (options.page === 2 && !inserted) {
          inserted = true;
          statusHistory.push(otherRun({ id: top + 151 }));
        }
        return read(options);
      });
      return [];
    });
    await fixture.run();
    // Found before publishing: this run's pending decision never replaces it.
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
  });

  it('does not take the timer marker of another PR for a decision', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(
        otherRun({ state: 'pending', description: 'Codex review wait started (PR #4).' }),
      );
      throw new Error('API unavailable');
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('reads only the newest page of a long status history', async () => {
    const statusHistory = Array.from({ length: 1000 }, (_, i) => ({
      id: i + 1,
      sha: HEAD,
      context: 'ci',
      state: 'success',
    }));
    const fixture = setup({ statusHistory });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
    expect(fixture.api.statuses.mock.calls.length).toBeGreaterThan(0);
    for (const [request] of fixture.api.statuses.mock.calls) expect(request.page ?? 1).toBe(1);
  });

  it('compares with the newest decision of another run only', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [] });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(
        otherRun({
          id: 2000,
          state: 'pending',
          description: 'Another open PR uses this commit. Push a unique commit.',
        }),
        otherRun({ id: 2001, state: 'pending', description: WAITING }),
      );
      return [];
    });
    await fixture.run();
    // The run read both decisions after its evaluation and compared with the newer one,
    // which matches its own.
    const evaluated = fixture.api.comments.mock.invocationCallOrder[0];
    const { invocationCallOrder, results } = fixture.api.statuses.mock;
    const read = (
      await Promise.all(
        results.filter((_, i) => invocationCallOrder[i] > evaluated).map((r) => r.value),
      )
    ).flatMap((r) => (Array.isArray(r) ? r : r.data).map((status) => status.id));
    expect(read).toEqual(expect.arrayContaining([2000, 2001]));
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
    ]);
  });

  it('does not skip a PR whose head commit another open PR uses', async () => {
    const fixture = setup({
      comments: [],
      skipLabels: ['skip-codex'],
      pull: { ...PULL, labels: [{ name: 'skip-codex' }] },
      openPulls: [{ number: 4, head: { sha: HEAD }, base: { ref: 'dev' } }],
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', 'Another open PR uses this commit. Push a unique commit.'],
    ]);
  });

  it('does not publish a skip success when the label is gone right before', async () => {
    const statusHistory = [];
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    fixture.api.pull.mockResolvedValue({ data: labelled });
    fixture.api.openPulls.mockImplementationOnce(async () => {
      // The duplicate check runs between reading the label and the check right before
      // publishing. The label is removed meanwhile.
      fixture.api.pull.mockResolvedValue({ data: PULL });
      return [];
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
    ]);
    // The first round chose the skip: its duplicate check, which stopped the skip, ran
    // before any status was written. The next round evaluates the review, with a
    // duplicate check of its own.
    expect(fixture.api.openPulls).toHaveBeenCalledTimes(2);
    expect(fixture.api.openPulls.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.api.status.mock.invocationCallOrder[0],
    );
    expect(fixture.api.comments).toHaveBeenCalledTimes(1);
  });

  it('does not keep its own success when the response to its write is lost', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      // GitHub stores the status, but the response does not arrive.
      const response = await publish(status);
      if (status.state === 'success') throw new Error('connection reset');
      return response;
    });
    await expect(fixture.run()).rejects.toThrow('connection reset');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('keeps a matching success another run published before its lost write', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      // Another run publishes the same review success while this run evaluates.
      statusHistory.push(
        otherRun({
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          target_url: SUMMARY.html_url,
        }),
      );
      return [SUMMARY];
    });
    fixture.api.comments.mockResolvedValue([SUMMARY]);
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      // This run's success is not stored, and the response does not arrive.
      if (status.state === 'success') throw new Error('connection reset');
      return publish(status);
    });
    await expect(fixture.run()).rejects.toThrow('connection reset');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
  });

  it('replaces the withdrawal of another run when it fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      // That run may have been cancelled before deciding again.
      statusHistory.push(
        otherRun({
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          state: 'pending',
          description: RECHECKING,
        }),
      );
      throw new Error('API unavailable');
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('compares a decision published while it withdraws in the next round', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const nextId = () => Math.max(...statusHistory.map((s) => s.id)) + 1;
    let firstId;
    fixture.api.comments.mockImplementationOnce(async () => {
      // Another run decides differently while this one evaluates: a conflict.
      firstId = nextId();
      statusHistory.push(otherRun({ id: firstId, state: 'pending', description: WAITING }));
      return [SUMMARY];
    });
    fixture.api.comments.mockResolvedValue([SUMMARY]);
    const statuses = fixture.api.statuses.getMockImplementation();
    let published = false;
    fixture.api.statuses.mockImplementation(async (options) => {
      const result = await statuses(options);
      // Right after the conflict check read it, yet another run decides differently.
      if (!published && result.data.some((status) => status.id === firstId)) {
        published = true;
        statusHistory.push(
          otherRun({ id: nextId(), state: 'pending', description: 'Codex review requested.' }),
        );
      }
      return result;
    });
    await fixture.run();
    // One evaluation per decision of the other runs, and a last one that agrees.
    expect(fixture.api.comments).toHaveBeenCalledTimes(3);
    expect(states(fixture).at(-1)).toEqual(['success', REVIEWED]);
  });

  it('publishes its success after a run of an earlier version that started since', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [SUMMARY] });
    const nextId = () => Math.max(999, ...statusHistory.map((s) => s.id)) + 1;
    const legacy = { target_url: 'https://github.com/example/game/actions/runs/7' };
    let evaluations = 0;
    fixture.api.comments.mockImplementation(async () => {
      evaluations++;
      // Earlier versions publish this start status and do not compare their decision.
      if (evaluations === 1)
        statusHistory.push(
          otherRun({
            id: nextId(),
            state: 'pending',
            description: 'Checking Codex review of this commit.',
            ...legacy,
          }),
        );
      if (evaluations === 2) statusHistory.push(otherRun({ id: nextId(), ...legacy }));
      return [SUMMARY];
    });
    await fixture.run();
    expect(evaluations).toBe(2);
    // Its own success is the newest status, not the decision of the earlier version.
    const latest = statusHistory.reduce((a, b) => (b.id > a.id ? b : a));
    expect(latest.target_url).not.toBe(legacy.target_url);
    expect(latest.state).toBe('success');
  });

  it('evaluates again when a run starts while it reads the PR', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory, comments: [SUMMARY] });
    const pull = fixture.api.pull.getMockImplementation();
    let reads = 0;
    fixture.api.pull.mockImplementation(async (...args) => {
      // A run starts while this round reads the PR: it may have read the PR later.
      if (++reads === 2)
        statusHistory.push(
          otherRun({
            id: Math.max(999, ...statusHistory.map((s) => s.id)) + 1,
            state: 'pending',
            description: CHECKING,
          }),
        );
      return pull(...args);
    });
    await fixture.run();
    // Its success waits for that run: it evaluates once more first.
    expect(fixture.api.comments).toHaveBeenCalledTimes(2);
    expect(states(fixture).at(-1)).toEqual(['success', REVIEWED]);
  });

  it('reads the statuses again before it retries a failed error write', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const UNABLE = 'Unable to verify Codex review. Re-run this workflow.';
    const publish = fixture.api.status.getMockImplementation();
    let lost = false;
    fixture.api.status.mockImplementation(async (status) => {
      const result = await publish(status);
      if (status.description === UNABLE && !lost) {
        lost = true;
        // The write is stored, its response is lost, and another run decides.
        statusHistory.push(
          otherRun({
            id: Math.max(999, ...statusHistory.map((s) => s.id)) + 1,
            state: 'pending',
            description: 'Codex review requested.',
          }),
        );
        throw new Error('connection reset');
      }
      return result;
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture).filter(([, description]) => description === UNABLE)).toHaveLength(1);
    // The retry read the statuses after the failed write and kept the newer decision.
    const failedWrite = fixture.api.status.mock.invocationCallOrder.at(-1);
    expect(Math.max(...fixture.api.statuses.mock.invocationCallOrder)).toBeGreaterThan(failedWrite);
    expect(statusHistory.reduce((a, b) => (b.id > a.id ? b : a)).description).toBe(
      'Codex review requested.',
    );
  });

  it('publishes a decision its own start status hid again when it fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const hidden = { target_url: 'https://github.com/example/game/actions/runs/7' };
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementationOnce(async (status) => {
      // Another run decides after this run checked for decisions, before its start.
      statusHistory.push(
        otherRun({ id: Math.max(999, ...statusHistory.map((s) => s.id)) + 1, ...hidden }),
      );
      return publish(status);
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
    expect(fixture.api.status).toHaveBeenLastCalledWith(expect.objectContaining(hidden));
  });

  it('fails closed when another run decides while it restores a hidden success', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const nextId = () => Math.max(999, ...statusHistory.map((s) => s.id)) + 1;
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      // Another run decides after this run checked for decisions, before its start.
      if (status.description === CHECKING) statusHistory.push(otherRun({ id: nextId() }));
      // A third run publishes pending after this run read the statuses for the restore.
      if (status.state === 'success')
        statusHistory.push(otherRun({ id: nextId(), state: 'pending', description: 'Waiting.' }));
      return publish(status);
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('fails closed when another run starts while it restores a hidden success', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const nextId = () => Math.max(999, ...statusHistory.map((s) => s.id)) + 1;
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      if (status.description === CHECKING) statusHistory.push(otherRun({ id: nextId() }));
      const response = await publish(status);
      // A third run starts right after the restore.
      if (status.state === 'success')
        statusHistory.push(otherRun({ id: nextId(), state: 'pending', description: CHECKING }));
      return response;
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('fails closed when another run withdraws a success while it restores one', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const nextId = () => Math.max(999, ...statusHistory.map((s) => s.id)) + 1;
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      if (status.description === CHECKING) statusHistory.push(otherRun({ id: nextId() }));
      const response = await publish(status);
      // Another run withdraws a success right after the restore.
      if (status.state === 'success')
        statusHistory.push(
          otherRun({
            id: nextId(),
            state: 'pending',
            description: 'Checking the Codex review of this commit again.',
          }),
        );
      return response;
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('fails closed when it cannot check a restored success', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    const read = fixture.api.statuses.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      if (status.description === CHECKING)
        statusHistory.push(otherRun({ id: Math.max(999, ...statusHistory.map((s) => s.id)) + 1 }));
      // The statuses cannot be read after the restore.
      if (status.state === 'success')
        fixture.api.statuses.mockImplementation(async (options) =>
          options.per_page === 1 ? read(options) : Promise.reject(new Error('down')),
        );
      return publish(status);
    });
    fixture.api.comments.mockRejectedValue(new Error('API unavailable'));
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      // The restore, then the error because the read after it failed.
      ['success', REVIEWED],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
    const restore = fixture.api.status.mock.invocationCallOrder[1];
    const failedReads = fixture.api.statuses.mock.results
      .map((result, i) => [result, fixture.api.statuses.mock.invocationCallOrder[i]])
      .filter(([result, order]) => order > restore && result.type === 'return')
      .map(([result]) => result.value);
    await expect(Promise.any(failedReads)).rejects.toThrow();
    expect(failedReads.length).toBeGreaterThan(0);
  });

  it('fails instead of reading pages without end', async () => {
    const fixture = setup({ comments: [SUMMARY] });
    // A page of new statuses arrives before every read: each page shows only them.
    let next = 1_000_000;
    fixture.api.statuses.mockImplementation(async ({ per_page = 30 }) => {
      next += per_page;
      return { data: Array.from({ length: per_page }, (_, i) => otherRun({ id: next - i })) };
    });
    await expect(fixture.run()).rejects.toThrow('keep changing');
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'error' }),
    );
  });

  it('keeps the start status of another run when it fails', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(
        otherRun({
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          state: 'pending',
          description: CHECKING,
        }),
      );
      throw new Error('API unavailable');
    });
    await expect(fixture.run()).rejects.toThrow('API unavailable');
    expect(states(fixture)).toEqual([['pending', CHECKING]]);
  });

  it('does not count rounds for runs that only started as disagreement', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    let call = 0;
    fixture.api.comments.mockImplementation(async () => {
      call++;
      const id = Math.max(...statusHistory.map((s) => s.id)) + 1;
      // Three rounds with a different decision of another run, then three with runs
      // that only started.
      if (call <= 3) statusHistory.push(otherRun({ id, state: 'pending', description: WAITING }));
      else if (call <= 6)
        statusHistory.push(otherRun({ id, state: 'pending', description: CHECKING }));
      return [SUMMARY];
    });
    await fixture.run();
    expect(fixture.api.comments).toHaveBeenCalledTimes(7);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['success', REVIEWED],
    ]);
  });

  it('evaluates the review when the skip conditions keep changing', async () => {
    const statusHistory = [];
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    let reads = 0;
    // The label is added and removed again between every two reads. The first read is
    // the run's own, before its loop: each snapshot then sees the label and each check
    // right before publishing does not.
    fixture.api.pull.mockImplementation(async () => ({ data: reads++ % 2 ? labelled : PULL }));
    await fixture.run();
    // The run reads the PR once before its loop and checks the skip conditions again
    // for each of the five changes before it evaluates the review instead.
    expect(fixture.api.pull).toHaveBeenCalledTimes(14);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
    ]);
  });

  it('stops skipping after five changes of the skip conditions', async () => {
    const statusHistory = [];
    const labelled = { ...PULL, labels: [{ name: 'skip-codex' }] };
    const fixture = setup({ statusHistory, comments: [], skipLabels: ['skip-codex'] });
    let reads = 0;
    // The label changes five times, as above, and then stays.
    fixture.api.pull.mockImplementation(async () => {
      const read = reads++;
      return { data: read > 10 || read % 2 ? labelled : PULL };
    });
    await fixture.run();
    // The run reads the PR once before its loop and checks the skip conditions again
    // for each of the five changes before it evaluates the review instead.
    expect(fixture.api.pull).toHaveBeenCalledTimes(14);
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', WAITING],
    ]);
  });

  it('skips a PR whose head commit an open PR for another target uses', async () => {
    const fixture = setup({
      comments: [],
      skipLabels: ['skip-codex'],
      pull: { ...PULL, labels: [{ name: 'skip-codex' }] },
      openPulls: [{ number: 4, head: { sha: HEAD }, base: { ref: 'main' } }],
    });
    await fixture.run();
    expect(states(fixture)).toEqual([['success', 'Codex review skipped by label skip-codex.']]);
  });

  it('publishes an error when the statuses keep shifting while it reads them', async () => {
    const statusHistory = [];
    const fixture = setup({ statusHistory });
    const read = fixture.api.statuses.getMockImplementation();
    const ci = (id) => ({ id, sha: HEAD, context: 'ci', state: 'success' });
    const burst = () => {
      const top = Math.max(...statusHistory.map((s) => s.id));
      for (let i = 1; i <= 150; i++) statusHistory.push(ci(top + i));
    };
    fixture.api.comments.mockImplementationOnce(async () => {
      burst();
      // Every read of a second page meets another burst.
      fixture.api.statuses.mockImplementation(async (options) => {
        if (options.page === 2) burst();
        return read(options);
      });
      return [SUMMARY];
    });
    await expect(fixture.run()).rejects.toThrow('keep changing');
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['error', 'Unable to verify Codex review. Re-run this workflow.'],
    ]);
  });

  it('withdraws a success another run publishes during the delivery grace period', async () => {
    const statusHistory = [];
    const sleep = vi.fn(async () => {});
    const fixture = setup({ statusHistory, reactions: [], sleep });
    sleep.mockImplementationOnce(async () => {
      statusHistory.push(otherRun({ id: Math.max(...statusHistory.map((s) => s.id)) + 1 }));
    });
    await fixture.run();
    expect(states(fixture)).toEqual([
      ['pending', CHECKING],
      ['pending', RECHECKING],
      ['pending', WAITING],
    ]);
    // Withdrawn right after the sleep it was published in, not when the retries end.
    const withdrawn = fixture.api.status.mock.invocationCallOrder[1];
    expect(withdrawn).toBeLessThan(sleep.mock.invocationCallOrder[1]);
  });
});

describe('standalone branch configuration', () => {
  it('defaults to main and accepts distinct literal names', () => {
    expect(parseBranches()).toEqual(['main']);
    expect(parseBranches(' main, develop\nrelease/1.x\r\nmain\n')).toEqual([
      'main',
      'develop',
      'release/1.x',
    ]);
  });

  it.each(['', ' \n, ', 'release/*', 'main develop', 'release/?', 'release/[ab]', 'bad\\name'])(
    'rejects ambiguous or empty configuration %j',
    (value) => {
      expect(() => parseBranches(value)).toThrow('literal branch names');
    },
  );

  it('publishes a destination-specific status for a custom protected branch', async () => {
    const fixture = setup({ protectedBranches: ['develop'] });
    fixture.api.pull.mockResolvedValue({ data: { ...PULL, base: { ref: 'develop' } } });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: 'Codex review (develop)',
        state: 'success',
      }),
    );
  });

  it('skips branches not configured by the consumer', async () => {
    const fixture = setup({ protectedBranches: ['main'] });
    await fixture.run();
    expect(fixture.api.status).not.toHaveBeenCalled();
  });

  it('detects duplicate heads against a custom protected branch', async () => {
    const fixture = setup({
      protectedBranches: ['develop'],
      openPulls: [{ ...PULL, number: 4, base: { ref: 'develop' } }],
    });
    expect(await fixture.decision()).toMatchObject({ state: 'pending' });
  });

  it('does not block a PR whose head commit an open PR for another target branch uses', async () => {
    const fixture = setup({
      protectedBranches: ['dev', 'develop'],
      openPulls: [{ ...PULL, number: 4, base: { ref: 'develop' } }],
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: 'Codex review (dev)', state: 'success' }),
    );
  });

  it('refreshes the original PR on a custom branch after its duplicate closes', async () => {
    const original = { ...PULL, number: 3, base: { ref: 'develop' } };
    const duplicate = { ...original, number: 4, state: 'closed' };
    const fixture = setup({ protectedBranches: ['develop'], openPulls: [original] });
    fixture.context.payload = { action: 'closed', pull_request: duplicate };
    fixture.api.pull.mockImplementation(({ pull_number }) =>
      Promise.resolve({ data: pull_number === 3 ? original : duplicate }),
    );
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: 'Codex review (develop)',
        state: 'success',
      }),
    );
  });

  it('does not reuse the GitHub.com bot identity on another server', async () => {
    const fixture = setup();
    fixture.context.serverUrl = 'https://github.example.com';
    await expect(fixture.run()).rejects.toThrow('GitHub.com only');
    expect(fixture.api.status).not.toHaveBeenCalled();
  });

  it.each([0, -1, 'bad', '1.5', '9007199254740992'])(
    'rejects invalid PR number %s before publishing a status',
    async (number) => {
      const fixture = setup();
      fixture.context.payload = { inputs: { pr: number } };
      await expect(fixture.run()).rejects.toThrow('valid PR number');
      expect(fixture.api.status).not.toHaveBeenCalled();
    },
  );
});

describe('composite action entry point', () => {
  const action = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8'));
  const execute = compileFunction(
    `return (async () => { ${action.runs.steps[0].with.script} })()`,
    ['github', 'context', 'core'],
    { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
  );
  const runAction = (fixture, pr = '', timeout = '0', skip = '') => {
    vi.stubEnv('CODEX_GATE_SKIP_AUTHORS', skip);
    vi.stubEnv('CODEX_GATE_SKIP_BRANCHES', '');
    vi.stubEnv('CODEX_GATE_SKIP_LABELS', '');
    vi.stubEnv('CODEX_GATE_ACCEPT_REBASED', 'false');
    vi.stubEnv('CODEX_GATE_REQUEST_TOKEN', '');
    vi.stubEnv('CODEX_GATE_ACTION_PATH', fileURLToPath(new URL('..', import.meta.url)));
    vi.stubEnv('CODEX_GATE_BRANCHES', 'develop');
    vi.stubEnv('CODEX_GATE_PR', pr);
    vi.stubEnv('CODEX_GATE_REVIEW_TIMEOUT', timeout);
    fixture.api.pull.mockResolvedValue({ data: { ...PULL, base: { ref: 'develop' } } });
    return execute(fixture.github, fixture.context, { info: vi.fn() });
  };

  it('loads the packaged module and handles a PR event with configured branches', async () => {
    const fixture = setup();
    await runAction(fixture);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        owner: 'example',
        repo: 'game',
        context: 'Codex review (develop)',
        state: 'success',
      }),
    );
  });

  it('infers the PR number from a Codex issue-comment event', async () => {
    const fixture = setup();
    fixture.context.payload = { issue: { number: 12, pull_request: {} } };
    await runAction(fixture);
    expect(fixture.api.pull).toHaveBeenCalledWith(expect.objectContaining({ pull_number: 12 }));
  });

  it('accepts a manual PR input while preserving the real Context repo getter', async () => {
    const fixture = setup();
    const { repo, ...fields } = fixture.context;
    fixture.context = Object.assign(
      Object.create({
        get repo() {
          return repo;
        },
      }),
      fields,
    );
    await runAction(fixture, '9');
    expect(fixture.api.pull).toHaveBeenCalledWith({
      owner: 'example',
      repo: 'game',
      pull_number: 9,
    });
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        context: 'Codex review (develop)',
      }),
    );
  });

  it('wires the optional timeout input into the action', async () => {
    vi.useFakeTimers();
    const fixture = setup({ comments: [] });
    const run = runAction(fixture, '', '12');
    await vi.runAllTimersAsync();
    await run;
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: expect.stringContaining('wait expired after 12 min'),
      }),
    );
  });

  it('wires the skip-authors input into the action', async () => {
    const fixture = setup({ comments: [] });
    fixture.api.pull.mockResolvedValue({
      data: { ...PULL, base: { ref: 'develop' }, user: { login: 'renovate[bot]' } },
    });
    const { github, context } = fixture;
    vi.stubEnv('CODEX_GATE_ACTION_PATH', fileURLToPath(new URL('..', import.meta.url)));
    vi.stubEnv('CODEX_GATE_BRANCHES', 'develop');
    vi.stubEnv('CODEX_GATE_PR', '');
    vi.stubEnv('CODEX_GATE_REVIEW_TIMEOUT', '0');
    vi.stubEnv('CODEX_GATE_SKIP_AUTHORS', 'dependabot[bot]\nrenovate[bot]');
    vi.stubEnv('CODEX_GATE_SKIP_BRANCHES', 'release-please--branches--main');
    await execute(github, context, { info: vi.fn() });
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: 'Codex review not required for PRs by renovate[bot].',
      }),
    );
  });

  it('rejects invalid skip-authors input before reaching GitHub', async () => {
    const fixture = setup();
    await expect(runAction(fixture, '', '0', 'renovate*')).rejects.toThrow('skip-authors');
    expect(fixture.api.pull).not.toHaveBeenCalled();
  });

  it('rejects invalid timeout input before reaching GitHub', async () => {
    const fixture = setup();
    await expect(runAction(fixture, '', '-1')).rejects.toThrow('review-timeout-minutes');
    expect(fixture.api.pull).not.toHaveBeenCalled();
  });

  it('rejects code-shaped PR input as invalid data before reaching GitHub', async () => {
    const fixture = setup();
    await expect(runAction(fixture, '1; throw new Error("executed")')).rejects.toThrow(
      'valid PR number',
    );
    expect(fixture.api.pull).not.toHaveBeenCalled();
  });
});

const START = Date.parse('2026-09-17T00:00:00Z');
function marker(overrides = {}) {
  return {
    id: 500,
    sha: HEAD,
    context: 'Codex review (dev)',
    state: 'pending',
    description: 'Codex review wait started (PR #3).',
    creator: { id: ACTIONS_BOT_ID },
    target_url: 'https://github.com/example/game/actions/runs/99',
    created_at: new Date(START).toISOString(),
    ...overrides,
  };
}
function timeoutSetup({ elapsed = 0, ...options } = {}) {
  let time = START + elapsed;
  const sleep = vi.fn(async (ms) => {
    time += ms;
  });
  const fixture = setup({
    comments: [],
    reviewTimeoutMinutes: 12,
    now: () => time,
    sleep,
    ...options,
  });
  return { ...fixture, sleep, elapsed: () => time - START };
}

describe('optional review timeout', () => {
  it.each(['-1', '1.5', '61', 'abc', '', ' 12', '12;process.exit()', 'Infinity'])(
    'rejects invalid input %j',
    (value) => {
      expect(() => parseReviewTimeoutMinutes(value)).toThrow('review-timeout-minutes');
    },
  );

  it('defaults to strict mode and accepts a bounded integer', () => {
    expect(parseReviewTimeoutMinutes()).toBe(0);
    expect(parseReviewTimeoutMinutes('12')).toBe(12);
    expect(parseReviewTimeoutMinutes('60')).toBe(60);
  });

  it('records a fresh clock, waits twelve minutes, and explicitly reports review bypass', async () => {
    const fixture = timeoutSetup();
    await fixture.run();
    expect(fixture.elapsed()).toBe(720_000);
    // Every request counts against the token's rate limit: a wait round reads the
    // status history twice, its newest id and one read for both checks.
    expect(fixture.api.statuses.mock.calls.length).toBeLessThanOrEqual(
      2 * fixture.sleep.mock.calls.length + 10,
    );
    expect(fixture.api.status.mock.calls.map(([status]) => status.state)).toEqual([
      'pending',
      'pending',
      'success',
    ]);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: 'Review wait expired after 12 min; no verified Codex review.',
      }),
    );
  });

  const otherSuccess = {
    id: 5000,
    sha: HEAD,
    context: 'Codex review (dev)',
    state: 'success',
    description: 'Codex reviewed this commit. All review threads must also be resolved.',
  };
  // The run a start status of another run links to.
  const OTHER_RUN_URL = 'https://github.com/example/game/actions/runs/456';
  const gateStates = (fixture) =>
    fixture.api.status.mock.calls.map(([status]) => [status.state, status.description]);
  const CHECKING_TEXT = 'Checking the Codex review of this commit.';
  const RECHECKING_TEXT = 'Checking the Codex review of this commit again.';

  it('does not start the clock over a decision another run just published', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    fixture.api.comments.mockImplementationOnce(async () => {
      statusHistory.push(otherSuccess);
      fixture.api.comments.mockResolvedValue([SUMMARY]);
      return [];
    });
    await fixture.run();
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', RECHECKING_TEXT],
      ['success', otherSuccess.description],
    ]);
    expect(fixture.sleep).not.toHaveBeenCalled();
  });

  it('evaluates again when another run decides while it starts the clock', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.description === 'Codex review wait started (PR #3).') {
        statusHistory.push(otherSuccess);
        fixture.api.comments.mockResolvedValue([SUMMARY]);
      }
      return response;
    });
    await fixture.run();
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['pending', RECHECKING_TEXT],
      ['success', otherSuccess.description],
    ]);
    expect(fixture.sleep).not.toHaveBeenCalled();
  });

  it('withdraws a success another run publishes while it waits', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({ ...otherSuccess, id: Math.max(...statusHistory.map((s) => s.id)) + 1 });
      return sleep(ms);
    });
    await fixture.run();
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['pending', RECHECKING_TEXT],
      ['success', 'Review wait expired after 12 min; no verified Codex review.'],
    ]);
    // Withdrawn right after the sleep it was published in, not when the wait expired.
    const withdrawn = fixture.api.status.mock.invocationCallOrder[2];
    expect(withdrawn).toBeLessThan(fixture.sleep.mock.invocationCallOrder[1]);
  });

  it('keeps comparing in the wait after a conflict while it started the clock', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const nextId = () => Math.max(...statusHistory.map((s) => s.id)) + 1;
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.description === 'Codex review wait started (PR #3).')
        statusHistory.push({ ...otherSuccess, id: nextId() });
      return response;
    });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({ ...otherSuccess, id: nextId() });
      return sleep(ms);
    });
    await fixture.run();
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['pending', RECHECKING_TEXT],
      ['pending', RECHECKING_TEXT],
      ['success', 'Review wait expired after 12 min; no verified Codex review.'],
    ]);
    // The second success is withdrawn right after the sleep it was published in.
    const withdrawn = fixture.api.status.mock.invocationCallOrder[3];
    expect(withdrawn).toBeLessThan(fixture.sleep.mock.invocationCallOrder[1]);
  });

  it('stops waiting when a newer run starts', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: OTHER_RUN_URL,
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.sleep).toHaveBeenCalledTimes(1);
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
    ]);
  });

  it.each([
    ['has finished', (api) => api.workflowRun.mockResolvedValue({ data: { status: 'completed' } })],
    ['is queued', (api) => api.workflowRun.mockResolvedValue({ data: { status: 'queued' } })],
    ['cannot be read', (api) => api.workflowRun.mockRejectedValue(new Error('Not Found'))],
  ])('keeps waiting when the run of a newer start %s', async (_label, arrange) => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    arrange(fixture.api);
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      // A newer run starts and is cancelled before it decides.
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: OTHER_RUN_URL,
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.api.workflowRun).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'example', repo: 'game', run_id: '456' }),
    );
    expect(fixture.elapsed()).toBe(720_000);
    expect(gateStates(fixture).at(-1)).toEqual([
      'success',
      'Review wait expired after 12 min; no verified Codex review.',
    ]);
  });

  it('reads the state of a finished newer run once', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    fixture.api.workflowRun.mockResolvedValue({ data: { status: 'completed' } });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: OTHER_RUN_URL,
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.sleep.mock.calls.length).toBeGreaterThan(2);
    expect(fixture.api.workflowRun).toHaveBeenCalledTimes(1);
  });

  it('hands off to a rerun of a newer run that had finished', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    fixture.api.workflowRun
      .mockResolvedValueOnce({ data: { status: 'completed' } })
      .mockResolvedValue({ data: { status: 'in_progress' } });
    const sleep = fixture.sleep.getMockImplementation();
    const start = () =>
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: OTHER_RUN_URL,
      });
    // The newer run is cancelled, then rerun: same run id, a new start status.
    fixture.sleep
      .mockImplementationOnce(async (ms) => {
        start();
        return sleep(ms);
      })
      .mockImplementationOnce(async (ms) => {
        start();
        return sleep(ms);
      });
    await fixture.run();
    expect(fixture.sleep).toHaveBeenCalledTimes(2);
    expect(fixture.api.workflowRun).toHaveBeenCalledTimes(2);
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
    ]);
  });

  it('does not hand off to a start status that links to no run of this repository', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: 'https://github.com/example/other/actions/runs/456',
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.api.workflowRun).not.toHaveBeenCalled();
    expect(fixture.elapsed()).toBe(720_000);
  });

  it('stops waiting when a newer run starts while it starts the clock', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.description === 'Codex review wait started (PR #3).')
        statusHistory.push({
          ...otherSuccess,
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          state: 'pending',
          description: CHECKING_TEXT,
          target_url: OTHER_RUN_URL,
        });
      return response;
    });
    await fixture.run();
    expect(fixture.sleep).not.toHaveBeenCalled();
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
    ]);
  });

  it('does not hand off to a run that started before it', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementationOnce(async (status) => {
      // The other run starts after this run's baseline, but before this run's own start.
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(999, ...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        // A run in progress: only the exclusion under test stops the handoff.
        target_url: OTHER_RUN_URL,
      });
      return publish(status);
    });
    await fixture.run();
    expect(fixture.elapsed()).toBe(720_000);
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['success', 'Review wait expired after 12 min; no verified Codex review.'],
    ]);
  });

  it('does not hand off to a run that withdrew a success after its start', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      // A newer run starts, withdraws a success and is cancelled before it decides.
      for (const description of [CHECKING_TEXT, RECHECKING_TEXT])
        statusHistory.push({
          ...otherSuccess,
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          state: 'pending',
          description,
          // A run in progress: only the exclusion under test stops the handoff.
          target_url: OTHER_RUN_URL,
        });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.elapsed()).toBe(720_000);
    expect(gateStates(fixture).at(-1)).toEqual([
      'success',
      'Review wait expired after 12 min; no verified Codex review.',
    ]);
  });

  it('hands off to a newer run that was queued at the previous check', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    fixture.api.workflowRun
      .mockResolvedValueOnce({ data: { status: 'queued' } })
      .mockResolvedValue({ data: { status: 'in_progress' } });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: OTHER_RUN_URL,
      });
      return sleep(ms);
    });
    await fixture.run();
    // Queued at the check after the first sleep, in progress at the next one.
    expect(fixture.sleep).toHaveBeenCalledTimes(2);
    expect(fixture.api.workflowRun).toHaveBeenCalledTimes(2);
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
    ]);
  });

  it('hands off to a newer run when a third run withdraws a success', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      // A newer run starts, then a third run withdraws a success.
      for (const [description, target_url] of [
        [CHECKING_TEXT, OTHER_RUN_URL],
        [RECHECKING_TEXT, 'https://github.com/example/game/actions/runs/789'],
      ])
        statusHistory.push({
          ...otherSuccess,
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
          state: 'pending',
          description,
          target_url,
        });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.sleep).toHaveBeenCalledTimes(1);
    expect(fixture.api.workflowRun).toHaveBeenCalledWith(
      expect.objectContaining({ run_id: '456' }),
    );
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
    ]);
  });

  it('does not hand off to a run of an earlier gate version', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      // Earlier versions publish this start status and do not compare their decision.
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: 'Checking Codex review of this commit.',
        // A run in progress: only the exclusion under test stops the handoff.
        target_url: OTHER_RUN_URL,
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.elapsed()).toBe(720_000);
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['success', 'Review wait expired after 12 min; no verified Codex review.'],
    ]);
  });

  it('withdraws a success it kept in place of its start status before it waits', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    let reads = 0;
    const pull = fixture.api.pull.getMockImplementation();
    fixture.api.pull.mockImplementation(async (...args) => {
      // Published while the run takes its snapshot: the next round keeps it in place.
      if (++reads === 2)
        statusHistory.push({
          ...otherSuccess,
          id: Math.max(999, ...statusHistory.map((s) => s.id)) + 1,
        });
      return pull(...args);
    });
    await fixture.run();
    expect(gateStates(fixture)).toEqual([
      ['pending', RECHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['success', 'Review wait expired after 12 min; no verified Codex review.'],
    ]);
  });

  it('keeps the earliest clock when another run records one while it reads', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const publish = fixture.api.status.getMockImplementation();
    fixture.api.status.mockImplementation(async (status) => {
      if (status.description === 'Codex review wait started (PR #3).')
        // Another run's clock, recorded a minute earlier while this run read the history.
        statusHistory.push(
          marker({
            id: Math.max(...statusHistory.map((s) => s.id)) + 1,
            created_at: new Date(START - 60_000).toISOString(),
          }),
        );
      return publish(status);
    });
    await fixture.run();
    expect(fixture.elapsed()).toBe(660_000);
  });

  it('compares a success published while it withdraws before the timer is read', async () => {
    const statusHistory = [marker({ id: 900 })];
    const fixture = timeoutSetup({ statusHistory });
    const nextId = () => Math.max(...statusHistory.map((s) => s.id)) + 1;
    let pendingId;
    fixture.api.comments.mockImplementationOnce(async () => {
      // Another run decides differently while this one evaluates: the check before the
      // existing timer is read finds the conflict.
      pendingId = nextId();
      statusHistory.push({
        ...otherSuccess,
        id: pendingId,
        state: 'pending',
        description: 'Codex review requested by another run.',
      });
      return [];
    });
    const statuses = fixture.api.statuses.getMockImplementation();
    let published = false;
    let injectedAt;
    fixture.api.statuses.mockImplementation(async (options) => {
      const result = await statuses(options);
      // Right after the conflict check read that decision, yet another run succeeds.
      if (!published && result.data.some((status) => status.id === pendingId)) {
        published = true;
        statusHistory.push({ ...otherSuccess, id: nextId() });
        injectedAt = fixture.api.statuses.mock.invocationCallOrder.at(-1);
      }
      return result;
    });
    await fixture.run();
    const states = gateStates(fixture);
    expect(states).toContainEqual(['pending', RECHECKING_TEXT]);
    // The success published after the first check is withdrawn before the run first
    // sleeps, not when the wait expires.
    const { calls, invocationCallOrder } = fixture.api.status.mock;
    expect(
      calls.some(
        ([status], i) =>
          status.description === RECHECKING_TEXT &&
          invocationCallOrder[i] > injectedAt &&
          invocationCallOrder[i] < fixture.sleep.mock.invocationCallOrder[0],
      ),
    ).toBe(true);
    expect(states.at(-1)).toEqual([
      'success',
      'Review wait expired after 12 min; no verified Codex review.',
    ]);
  });

  it('compares a success published after its withdrawal before the timer is read', async () => {
    const statusHistory = [marker({ id: 900 })];
    const fixture = timeoutSetup({ statusHistory });
    const nextId = () => Math.max(...statusHistory.map((s) => s.id)) + 1;
    let pendingId;
    fixture.api.comments.mockImplementationOnce(async () => {
      // Another run decides differently while this one evaluates.
      pendingId = nextId();
      statusHistory.push({
        ...otherSuccess,
        id: pendingId,
        state: 'pending',
        description: 'Codex review requested by another run.',
      });
      return [];
    });
    const statuses = fixture.api.statuses.getMockImplementation();
    let published = false;
    let injectedAt;
    fixture.api.statuses.mockImplementation(async (options) => {
      // After the withdrawal, right before the next round reads the newest status id,
      // yet another run succeeds.
      if (!published && pendingId && options.per_page === 1) {
        published = true;
        statusHistory.push({ ...otherSuccess, id: nextId() });
        injectedAt = fixture.api.statuses.mock.invocationCallOrder.at(-1);
      }
      return statuses(options);
    });
    await fixture.run();
    expect(published).toBe(true);
    // The success published after the first check is withdrawn before the run first
    // sleeps, not when the wait expires.
    const { calls, invocationCallOrder } = fixture.api.status.mock;
    expect(
      calls.some(
        ([status], i) =>
          status.description === RECHECKING_TEXT &&
          invocationCallOrder[i] > injectedAt &&
          invocationCallOrder[i] < fixture.sleep.mock.invocationCallOrder[0],
      ),
    ).toBe(true);
    expect(gateStates(fixture).at(-1)).toEqual([
      'success',
      'Review wait expired after 12 min; no verified Codex review.',
    ]);
  });

  it('hands off to a newer run when it kept another decision in place of its start', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const nextId = () => Math.max(999, ...statusHistory.map((s) => s.id)) + 1;
    let reads = 0;
    const pull = fixture.api.pull.getMockImplementation();
    fixture.api.pull.mockImplementation(async (...args) => {
      // The same decision this run reaches, published while it takes its snapshot.
      if (++reads === 2)
        statusHistory.push({
          ...otherSuccess,
          id: nextId(),
          state: 'pending',
          description: 'Waiting for Codex to review this commit.',
        });
      return pull(...args);
    });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      statusHistory.push({
        ...otherSuccess,
        id: nextId(),
        state: 'pending',
        description: CHECKING_TEXT,
        target_url: OTHER_RUN_URL,
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.sleep).toHaveBeenCalledTimes(1);
    expect(gateStates(fixture)).toEqual([['pending', 'Codex review wait started (PR #3).']]);
  });

  it('finds the timer on a later page of the status history', async () => {
    const statusHistory = [
      marker({ created_at: new Date(START - 300_000).toISOString() }),
      ...Array.from({ length: 150 }, (_, i) => ({
        ...otherSuccess,
        id: 600 + i,
        context: 'ci/build',
      })),
    ];
    const fixture = timeoutSetup({ statusHistory });
    await fixture.run();
    expect(fixture.elapsed()).toBe(420_000);
  });

  it('finds the timer below a long stable status history', async () => {
    const statusHistory = [
      marker({ id: 1, created_at: new Date(START - 300_000).toISOString() }),
      ...Array.from({ length: 10_050 }, (_, i) => ({
        ...otherSuccess,
        id: 2 + i,
        context: 'ci/build',
      })),
    ];
    const fixture = timeoutSetup({ statusHistory });
    await fixture.run();
    expect(fixture.elapsed()).toBe(420_000);
  });

  it('keeps a success another run publishes after its wait expired when it then fails', async () => {
    const statusHistory = [marker()];
    const fixture = timeoutSetup({ elapsed: 720_000, statusHistory });
    const expired = 'Review wait expired after 12 min; no verified Codex review.';
    const publish = fixture.api.status.getMockImplementation();
    let failNext = false;
    fixture.api.status.mockImplementation(async (status) => {
      const response = await publish(status);
      if (status.description === expired) {
        statusHistory.push({
          ...otherSuccess,
          id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        });
        failNext = true;
      }
      return response;
    });
    const statuses = fixture.api.statuses.getMockImplementation();
    fixture.api.statuses.mockImplementation(async (options) => {
      // The comparison after its own success fails once.
      if (failNext) {
        failNext = false;
        throw new Error('down');
      }
      return statuses(options);
    });
    await expect(fixture.run()).rejects.toThrow('down');
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['success', expired],
    ]);
    // The other run's success is still the newest status.
    const latest = statusHistory.reduce((a, b) => (b.id > a.id ? b : a));
    expect(latest).toMatchObject({
      state: otherSuccess.state,
      description: otherSuccess.description,
    });
  });

  it('keeps waiting when another run withdraws a success', async () => {
    const statusHistory = [];
    const fixture = timeoutSetup({ statusHistory });
    const sleep = fixture.sleep.getMockImplementation();
    fixture.sleep.mockImplementationOnce(async (ms) => {
      // A run withdrawing a success is no newer run: it may itself stop for this one.
      statusHistory.push({
        ...otherSuccess,
        id: Math.max(...statusHistory.map((s) => s.id)) + 1,
        state: 'pending',
        description: RECHECKING_TEXT,
      });
      return sleep(ms);
    });
    await fixture.run();
    expect(fixture.elapsed()).toBe(720_000);
    expect(gateStates(fixture)).toEqual([
      ['pending', CHECKING_TEXT],
      ['pending', 'Codex review wait started (PR #3).'],
      ['success', 'Review wait expired after 12 min; no verified Codex review.'],
    ]);
  });

  it.each([719_000, 720_000])(
    'does not pass before the persisted twelve-minute boundary (%i ms)',
    async (elapsed) => {
      const fixture = timeoutSetup({ elapsed, statusHistory: [marker()] });
      await fixture.run();
      expect(fixture.elapsed()).toBe(720_000);
      expect(fixture.sleep.mock.calls).toEqual(elapsed === 719_000 ? [[1000]] : []);
      expect(fixture.api.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: 'success' }),
      );
    },
  );

  it('retains the original clock on rerun and comment edits', async () => {
    const history = [marker()];
    const fixture = timeoutSetup({ elapsed: 600_000, statusHistory: history });
    fixture.context.payload = { issue: { number: 3, pull_request: {} }, action: 'edited' };
    await fixture.run();
    expect(fixture.elapsed()).toBe(720_000);
    expect(history.filter((status) => status.description === marker().description)).toHaveLength(1);
  });

  it.each([
    ['another commit', { sha: OTHER_HEAD }],
    ['another PR', { description: 'Codex review wait started (PR #4).' }],
    ['another base', { context: 'Codex review (main)' }],
    ['a human status', { creator: { id: 123 } }],
    ['another repository run', { target_url: 'https://github.com/attacker/repo/actions/runs/99' }],
    ['a non-workflow URL', { target_url: 'https://github.com/example/game/pull/3' }],
    ['a success status', { state: 'success' }],
    ['a non-marker status', { description: 'Waiting for Codex to review this commit.' }],
  ])('does not reuse %s to backdate the timer', async (_label, overrides) => {
    const fixture = timeoutSetup({ elapsed: 720_000, statusHistory: [marker(overrides)] });
    await fixture.run();
    expect(fixture.elapsed()).toBe(1_440_000);
  });

  it.each(['invalid', '2026-09-18T00:00:00Z'])(
    'fails closed on an invalid trusted timer timestamp %s',
    async (created_at) => {
      const fixture = timeoutSetup({ statusHistory: [marker({ created_at })] });
      await expect(fixture.run()).rejects.toThrow('Invalid GitHub timestamp');
      expect(fixture.api.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: 'error' }),
      );
    },
  );

  it('accepts a genuine review immediately without starting a timer', async () => {
    const fixture = timeoutSetup({ comments: [SUMMARY] });
    await fixture.run();
    expect(fixture.sleep).not.toHaveBeenCalled();
    expect(fixture.api.status).not.toHaveBeenCalledWith(
      expect.objectContaining({ description: marker().description }),
    );
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: expect.stringContaining('Codex reviewed'),
      }),
    );
  });

  it('accepts a genuine review that arrives during the wait', async () => {
    const fixture = timeoutSetup();
    fixture.api.comments.mockResolvedValueOnce([]).mockResolvedValue([SUMMARY]);
    await fixture.run();
    expect(fixture.elapsed()).toBe(30_000);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: expect.stringContaining('Codex reviewed'),
      }),
    );
  });

  it.each([
    ['new head', { head: { sha: OTHER_HEAD } }],
    ['new base', { base: { ref: 'main' } }],
    ['closed PR', { state: 'closed' }],
  ])('publishes no stale success if there is a %s while waiting', async (_label, change) => {
    const fixture = timeoutSetup();
    fixture.sleep.mockImplementationOnce(async () => {
      fixture.api.pull.mockResolvedValue({ data: { ...PULL, ...change } });
    });
    await fixture.run();
    expect(fixture.api.status.mock.calls.some(([status]) => status.state === 'success')).toBe(
      false,
    );
  });

  it.each(['statuses', 'comments', 'timeline', 'openPulls'])(
    'does not treat a %s API failure as a timeout',
    async (endpoint) => {
      const fixture = timeoutSetup({ elapsed: 720_000, statusHistory: [marker()] });
      fixture.api[endpoint].mockRejectedValue(new Error('API unavailable'));
      await expect(fixture.run()).rejects.toThrow('API unavailable');
      expect(fixture.api.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: 'error' }),
      );
    },
  );

  it('does not bypass duplicate open heads after twelve minutes', async () => {
    const fixture = timeoutSetup({
      elapsed: 720_000,
      statusHistory: [marker()],
      openPulls: [{ ...PULL, number: 4 }],
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'pending',
        description: expect.stringContaining('Another open PR'),
      }),
    );
  });

  it('does not bypass retargeted PRs after twelve minutes', async () => {
    const fixture = timeoutSetup({ elapsed: 720_000, statusHistory: [marker()] });
    fixture.api.timeline.mockResolvedValue([{ event: 'base_ref_changed' }]);
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'pending',
        description: expect.stringContaining('Target branch changed'),
      }),
    );
  });

  it('never uses timeout markers when the option is disabled', async () => {
    const fixture = timeoutSetup({
      reviewTimeoutMinutes: 0,
      elapsed: 720_000,
      statusHistory: [marker()],
    });
    await fixture.run();
    expect(fixture.sleep).not.toHaveBeenCalled();
    expect(fixture.api.status).not.toHaveBeenCalledWith(
      expect.objectContaining({ description: marker().description }),
    );
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('requires a GitHub Actions-created timer marker', async () => {
    const fixture = timeoutSetup();
    fixture.api.status.mockResolvedValue({ data: marker({ creator: { id: 123 } }) });
    await expect(fixture.run()).rejects.toThrow('GitHub Actions token');
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'error' }),
    );
  });
});

describe('skipped authors', () => {
  const renovatePull = { ...PULL, user: { login: 'renovate[bot]', type: 'Bot' } };

  it('accepts literal logins, case-insensitively, separated by commas or newlines', () => {
    expect(parseSkipAuthors('')).toEqual([]);
    expect(parseSkipAuthors('Renovate[bot], dependabot[bot]\nsome-user')).toEqual([
      'renovate[bot]',
      'dependabot[bot]',
      'some-user',
    ]);
  });

  it.each(['renovate*', 'renovate[bot', 'a b', '-user', 'user-', '[bot]', 'x"y'])(
    'rejects %s',
    (value) => {
      expect(() => parseSkipAuthors(value)).toThrow('skip-authors');
    },
  );

  it('publishes success without review evidence for a configured author', async () => {
    const fixture = setup({ comments: [], skipAuthors: ['renovate[bot]'], pull: renovatePull });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenCalledTimes(1);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sha: HEAD,
        context: 'Codex review (dev)',
        state: 'success',
        description: 'Codex review not required for PRs by renovate[bot].',
      }),
    );
    expect(fixture.api.comments).not.toHaveBeenCalled();
  });

  it('matches GitHub logins case-insensitively', async () => {
    const fixture = setup({
      comments: [],
      skipAuthors: 'RENOVATE[bot]',
      pull: { ...PULL, user: { login: 'Renovate[bot]' } },
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'success' }),
    );
  });

  it('still requires a review from authors that are not configured', async () => {
    const fixture = setup({
      comments: [],
      skipAuthors: ['renovate[bot]'],
      pull: { ...PULL, user: { login: 'renovate-fan' } },
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'pending',
        description: 'Waiting for Codex to review this commit.',
      }),
    );
  });

  it('skips no one by default', async () => {
    const fixture = setup({ comments: [], pull: renovatePull });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('still ignores unconfigured target branches', async () => {
    const fixture = setup({
      skipAuthors: ['renovate[bot]'],
      pull: { ...renovatePull, base: { ref: 'feature' } },
    });
    await fixture.run();
    expect(fixture.api.status).not.toHaveBeenCalled();
  });

  it('does not publish success if a new commit arrives first', async () => {
    const fixture = setup({ skipAuthors: ['renovate[bot]'], pull: renovatePull });
    fixture.api.pull
      .mockResolvedValueOnce({ data: renovatePull })
      .mockResolvedValue({ data: { ...renovatePull, head: { sha: OTHER_HEAD } } });
    await fixture.run();
    expect(fixture.api.status).not.toHaveBeenCalled();
  });
});

describe('skipped branches', () => {
  const RELEASE = 'release-please--branches--main';
  const releasePull = {
    ...PULL,
    user: { login: 'maintainer' },
    head: { sha: HEAD, ref: RELEASE, repo: { full_name: 'example/game' } },
  };

  it('accepts branch names with * wildcards and defaults to none', () => {
    expect(parseSkipBranches('')).toEqual([]);
    expect(parseSkipBranches(`${RELEASE}, other\n${RELEASE}`)).toEqual([RELEASE, 'other']);
    expect(parseSkipBranches(`${RELEASE}*`)).toEqual([`${RELEASE}*`]);
    for (const value of ['*', '**', 'release-?', 'release-[ab]', 'release\\x', 'release please'])
      expect(() => parseSkipBranches(value)).toThrow('* as the only wildcard');
  });

  it('matches * against any characters and everything else literally', () => {
    expect(matchesBranch(RELEASE, RELEASE)).toBe(true);
    expect(matchesBranch(RELEASE, `${RELEASE}--components--game`)).toBe(false);
    expect(matchesBranch(`${RELEASE}*`, RELEASE)).toBe(true);
    expect(matchesBranch(`${RELEASE}*`, `${RELEASE}--components--game`)).toBe(true);
    expect(matchesBranch(`${RELEASE}*`, `x${RELEASE}`)).toBe(false);
    expect(matchesBranch('release/*.x', 'release/1.x')).toBe(true);
    expect(matchesBranch('release/*.x', 'release/1-x')).toBe(false);
    expect(matchesBranch('*-release', 'feature/a-release')).toBe(true);
  });

  it('skips a head branch that matches a wildcard pattern', async () => {
    const fixture = setup({
      comments: [],
      skipBranches: [`${RELEASE}*`],
      pull: { ...releasePull, head: { ...releasePull.head, ref: `${RELEASE}--components--game` } },
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: `Codex review not required for PRs from branch ${RELEASE}--components--game.`,
      }),
    );
  });

  it('never skips a fork branch that matches a wildcard pattern', async () => {
    const fixture = setup({
      comments: [],
      skipBranches: [`${RELEASE}*`],
      pull: { ...releasePull, head: { ...releasePull.head, repo: { full_name: 'someone/game' } } },
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('publishes success without review evidence for a configured head branch', async () => {
    const fixture = setup({ comments: [], skipBranches: [RELEASE], pull: releasePull });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenCalledTimes(1);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: `Codex review not required for PRs from branch ${RELEASE}.`,
      }),
    );
  });

  it('never skips a same-named branch from a fork', async () => {
    const fixture = setup({
      comments: [],
      skipBranches: [RELEASE],
      pull: { ...releasePull, head: { ...releasePull.head, repo: { full_name: 'someone/game' } } },
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('matches branch names without * exactly', async () => {
    const fixture = setup({
      comments: [],
      skipBranches: [RELEASE],
      pull: { ...releasePull, head: { ...releasePull.head, ref: `${RELEASE}-2` } },
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('wires the skip-branches input into the action', async () => {
    const fixture = setup({ comments: [] });
    fixture.api.pull.mockResolvedValue({ data: { ...releasePull, base: { ref: 'develop' } } });
    vi.stubEnv('CODEX_GATE_ACTION_PATH', fileURLToPath(new URL('..', import.meta.url)));
    vi.stubEnv('CODEX_GATE_BRANCHES', 'develop');
    vi.stubEnv('CODEX_GATE_PR', '');
    vi.stubEnv('CODEX_GATE_REVIEW_TIMEOUT', '0');
    vi.stubEnv('CODEX_GATE_SKIP_AUTHORS', '');
    vi.stubEnv('CODEX_GATE_SKIP_BRANCHES', RELEASE);
    const action = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8'));
    const execute = compileFunction(
      `return (async () => { ${action.runs.steps[0].with.script} })()`,
      ['github', 'context', 'core'],
      { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
    );
    await execute(fixture.github, fixture.context, { info: vi.fn() });
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'success', context: 'Codex review (develop)' }),
    );
  });
});

describe('skipped labels', () => {
  const labeled = (...names) => ({ ...PULL, labels: names.map((name) => ({ name })) });

  it('accepts label names with spaces and defaults to none', () => {
    expect(parseSkipLabels('')).toEqual([]);
    expect(parseSkipLabels('skip-codex-review\nNo Review Needed')).toEqual([
      'skip-codex-review',
      'no review needed',
    ]);
    expect(() => parseSkipLabels('x'.repeat(51))).toThrow('skip-labels');
  });

  it('publishes success when the PR carries a configured label', async () => {
    const fixture = setup({
      comments: [],
      skipLabels: ['skip-codex-review'],
      pull: labeled('bug', 'Skip-Codex-Review'),
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenCalledTimes(1);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: 'Codex review skipped by label Skip-Codex-Review.',
      }),
    );
  });

  it('still requires a review when no configured label is present', async () => {
    const fixture = setup({
      comments: [],
      skipLabels: ['skip-codex-review'],
      pull: labeled('bug'),
    });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('wires the skip-labels input into the action', async () => {
    const fixture = setup({ comments: [] });
    fixture.api.pull.mockResolvedValue({
      data: { ...labeled('skip-codex-review'), base: { ref: 'develop' } },
    });
    vi.stubEnv('CODEX_GATE_ACTION_PATH', fileURLToPath(new URL('..', import.meta.url)));
    vi.stubEnv('CODEX_GATE_BRANCHES', 'develop');
    vi.stubEnv('CODEX_GATE_PR', '');
    vi.stubEnv('CODEX_GATE_REVIEW_TIMEOUT', '0');
    vi.stubEnv('CODEX_GATE_SKIP_AUTHORS', '');
    vi.stubEnv('CODEX_GATE_SKIP_BRANCHES', '');
    vi.stubEnv('CODEX_GATE_SKIP_LABELS', 'skip-codex-review');
    const action = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8'));
    const execute = compileFunction(
      `return (async () => { ${action.runs.steps[0].with.script} })()`,
      ['github', 'context', 'core'],
      { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
    );
    await execute(fixture.github, fixture.context, { info: vi.fn() });
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'success', context: 'Codex review (develop)' }),
    );
  });
});

describe('rebased reviews', () => {
  const OLD_ROW_BODY = BODY.replace('`2db9380`', '`aa59380`');
  const OLD_SUMMARY = { ...SUMMARY, body: OLD_ROW_BODY };
  const PATCH = (start) => `@@ -${start},3 +${start},4 @@\n a\n+b\n c`;
  const HEAD_DATE = '2026-09-15T10:00:00Z';

  function rebaseFixture({
    oldPatch = PATCH(10),
    newPatch = PATCH(42),
    comments = [OLD_SUMMARY],
    accept = true,
    requester = null,
    skipLabels = [],
    files,
  } = {}) {
    const fixture = setup({ comments, reactions: [THUMB] });
    fixture.context.payload = { action: 'synchronize', pull_request: { number: 3 } };
    fixture.api.commit.mockImplementation(({ ref }) =>
      Promise.resolve({
        data:
          ref === 'aa59380'
            ? { sha: OTHER_HEAD }
            : { sha: HEAD, commit: { committer: { date: HEAD_DATE } } },
      }),
    );
    fixture.api.compare = vi.fn(({ basehead }) =>
      Promise.resolve({
        data: {
          total_commits: 1,
          files: files ?? [
            {
              filename: 'src/a.rs',
              status: 'modified',
              patch: basehead.endsWith(OTHER_HEAD) ? oldPatch : newPatch,
            },
          ],
        },
      }),
    );
    fixture.github.rest.repos.compareCommitsWithBasehead = fixture.api.compare;
    const run = () =>
      runGate({
        github: fixture.github,
        context: fixture.context,
        core: { info: vi.fn() },
        protectedBranches: ['dev', 'main'],
        acceptRebasedReviews: accept,
        requester,
        skipLabels,
        sleep: () => Promise.resolve(),
      });
    return { ...fixture, run };
  }
  const requesterMock = () => ({
    rest: { issues: { createComment: vi.fn().mockResolvedValue({ data: {} }) } },
  });
  // Exactly one request, for this PR and its head.
  const expectRequest = (requester) => {
    expect(requester.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(requester.rest.issues.createComment).toHaveBeenCalledWith({
      owner: 'example',
      repo: 'game',
      issue_number: 3,
      body: `@codex review\n\n${requestMarker(HEAD)}`,
    });
  };

  it('parses the boolean option strictly', () => {
    expect(parseBoolean('x', 'true')).toBe(true);
    expect(parseBoolean('x', '')).toBe(false);
    expect(() => parseBoolean('accept-rebased-reviews', 'yes')).toThrow('accept-rebased-reviews');
  });

  it('accepts the review of an earlier commit when only hunk positions moved', async () => {
    const fixture = rebaseFixture();
    await fixture.run();
    expect(fixture.api.compare).toHaveBeenCalledWith(
      expect.objectContaining({ basehead: `dev...${HEAD}` }),
    );
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sha: HEAD,
        state: 'success',
        description: expect.stringContaining('earlier commit with the same changes'),
      }),
    );
  });

  it('keeps waiting for an earlier commit when the option is off', async () => {
    const fixture = rebaseFixture({ accept: false });
    await fixture.run();
    expect(fixture.api.compare).not.toHaveBeenCalled();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('waits for a new review when the changes differ', async () => {
    const fixture = rebaseFixture({ newPatch: `@@ -42,3 +42,4 @@\n a\n+changed\n c` });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'pending',
        description: 'Changes differ from the reviewed commit. Waiting for a new Codex review.',
      }),
    );
  });

  it('fails closed when GitHub cannot show the full comparison', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      filename: `f${i}`,
      status: 'added',
      patch: '+x',
    }));
    const fixture = rebaseFixture({ files: many });
    await fixture.run();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('requests a new review once with the user token when the changes differ', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    await fixture.run();
    expectRequest(requester);
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'pending',
        description: 'Changes differ from the reviewed commit. Requested a new Codex review.',
      }),
    );
  });

  const codexComment = (body, user = BOT, action = 'edited') => ({
    issue: { number: 3, pull_request: {} },
    action,
    comment: { user, body },
  });

  it.each([
    ['a Codex comment', { issue: { number: 3, pull_request: {} }, action: 'created' }],
    ['an unfinished Codex summary', codexComment('<!-- codex-pull-request-review-summary -->')],
    ['a completed summary by someone else', codexComment(OLD_ROW_BODY, { id: 1, login: 'x' })],
    ['a deleted Codex summary', codexComment(OLD_ROW_BODY, BOT, 'deleted')],
    ['a label change', { action: 'labeled', pull_request: { number: 3 } }],
    [
      'the removal of another label',
      { action: 'unlabeled', label: { name: 'bug' }, pull_request: { number: 3 } },
    ],
    ['a description edit', { action: 'edited', pull_request: { number: 3 } }],
  ])('leaves the request to the run of the push, not of %s', async (_label, payload) => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    fixture.context.payload = payload;
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description: 'Changes differ from the reviewed commit. Waiting for a new Codex review.',
      }),
    );
  });

  it('requests when Codex completes the review that was still running at the push', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    fixture.context.payload = codexComment(OLD_ROW_BODY);
    await fixture.run();
    expectRequest(requester);
  });

  it('requests when the skip label is removed', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({
      newPatch: '@@ -1 +1 @@\n+other',
      requester,
      skipLabels: ['skip-codex'],
    });
    fixture.context.payload = {
      action: 'unlabeled',
      label: { name: 'Skip-Codex' },
      pull_request: { number: 3 },
    };
    await fixture.run();
    expectRequest(requester);
  });

  it.each([
    ['its author', 'author', true],
    ['someone else', 'stranger', false],
  ])('requests for the original PR when %s closes its duplicate', async (_label, sender, asks) => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    const original = { ...PULL, number: 3, user: { login: 'author' } };
    const duplicate = { ...PULL, number: 4, state: 'closed', user: { login: sender } };
    fixture.api.openPulls.mockResolvedValue([original]);
    fixture.api.pull.mockImplementation(async ({ pull_number }) => ({
      data: pull_number === 3 ? original : duplicate,
    }));
    fixture.context.payload = {
      action: 'closed',
      pull_request: duplicate,
      sender: { login: sender },
    };
    await fixture.run();
    if (asks) expectRequest(requester);
    else expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('does not request for a PR whose status the closed PR did not share', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    const original = { ...PULL, number: 3, user: { login: 'author' } };
    // Same head, other target branch: its own status context.
    const closed = {
      ...PULL,
      number: 4,
      state: 'closed',
      base: { ref: 'feature' },
      user: { login: 'author' },
    };
    fixture.api.openPulls.mockResolvedValue([original]);
    fixture.api.pull.mockImplementation(async ({ pull_number }) => ({
      data: pull_number === 3 ? original : closed,
    }));
    fixture.context.payload = {
      action: 'closed',
      pull_request: closed,
      sender: { login: 'author' },
    };
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('does not request for the original PR on other events of a PR with its head', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    const original = { ...PULL, number: 3, user: { login: 'author' } };
    // Its target is not protected, so it never blocked the original.
    const other = { ...PULL, number: 4, base: { ref: 'feature' }, user: { login: 'author' } };
    fixture.api.openPulls.mockResolvedValue([original, other]);
    fixture.api.pull.mockImplementation(async ({ pull_number }) => ({
      data: pull_number === 3 ? original : other,
    }));
    fixture.context.payload = {
      action: 'labeled',
      label: { name: 'docs' },
      pull_request: other,
      sender: { login: 'author' },
    };
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('requests from a manual run', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    fixture.context.payload = { inputs: { pr: '3' } };
    await fixture.run();
    expectRequest(requester);
  });

  it('does not request when the head moves right before the request', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    const pulls = [PULL, PULL, PULL];
    fixture.api.pull.mockImplementation(async () => ({
      data: pulls.shift() ?? { ...PULL, head: { sha: OTHER_HEAD } },
    }));
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('does not request when a skip label is added right before the request', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({
      newPatch: '@@ -1 +1 @@\n+other',
      requester,
      skipLabels: ['skip-codex'],
    });
    fixture.api.comments.mockImplementationOnce(async () => {
      fixture.api.pull.mockResolvedValue({
        data: { ...PULL, labels: [{ name: 'skip-codex' }] },
      });
      return [OLD_SUMMARY];
    });
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'success',
        description: 'Codex review skipped by label skip-codex.',
      }),
    );
  });

  it('does not request when the review completed meanwhile', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    fixture.api.comments.mockResolvedValueOnce([OLD_SUMMARY]).mockResolvedValue([SUMMARY]);
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
    expect(fixture.api.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'success' }),
    );
  });

  it('does not request again when someone requested meanwhile', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other', requester });
    fixture.api.comments
      .mockResolvedValueOnce([OLD_SUMMARY])
      .mockResolvedValue([
        OLD_SUMMARY,
        { id: 7, user: { id: 5 }, body: `@codex review\n\n${requestMarker(HEAD)}` },
      ]);
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('does not request again when the marker for this head exists', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({
      newPatch: '@@ -1 +1 @@\n+other',
      requester,
      comments: [
        OLD_SUMMARY,
        { id: 7, user: { id: 5 }, body: `@codex review\n\n${requestMarker(HEAD)}` },
      ],
    });
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('does not request when someone asked for a review after the head commit', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({
      newPatch: '@@ -1 +1 @@\n+other',
      requester,
      comments: [
        OLD_SUMMARY,
        { id: 8, user: { id: 5 }, body: '@codex review', created_at: '2026-09-15T10:05:00Z' },
      ],
    });
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('still requests when the only manual request predates the head commit', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({
      newPatch: '@@ -1 +1 @@\n+other',
      requester,
      comments: [
        OLD_SUMMARY,
        { id: 8, user: { id: 5 }, body: '@codex review', created_at: '2026-09-15T09:00:00Z' },
      ],
    });
    await fixture.run();
    expect(requester.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  it('never requests a review for unchanged rebases', async () => {
    const requester = requesterMock();
    const fixture = rebaseFixture({ requester });
    await fixture.run();
    expect(requester.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('wires both inputs into the action', async () => {
    const fixture = rebaseFixture({ newPatch: '@@ -1 +1 @@\n+other' });
    fixture.api.pull.mockResolvedValue({ data: { ...PULL, base: { ref: 'develop' } } });
    const requester = requesterMock();
    const getOctokit = vi.fn(() => requester);
    vi.stubEnv('CODEX_GATE_ACTION_PATH', fileURLToPath(new URL('..', import.meta.url)));
    vi.stubEnv('CODEX_GATE_BRANCHES', 'develop');
    vi.stubEnv('CODEX_GATE_PR', '');
    vi.stubEnv('CODEX_GATE_REVIEW_TIMEOUT', '0');
    vi.stubEnv('CODEX_GATE_SKIP_AUTHORS', '');
    vi.stubEnv('CODEX_GATE_SKIP_BRANCHES', '');
    vi.stubEnv('CODEX_GATE_SKIP_LABELS', '');
    vi.stubEnv('CODEX_GATE_ACCEPT_REBASED', 'true');
    vi.stubEnv('CODEX_GATE_REQUEST_TOKEN', 'user-token');
    const action = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8'));
    const execute = compileFunction(
      `return (async () => { ${action.runs.steps[0].with.script} })()`,
      ['github', 'context', 'core', 'getOctokit'],
      { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
    );
    await execute(fixture.github, fixture.context, { info: vi.fn() }, getOctokit);
    expect(getOctokit).toHaveBeenCalledWith('user-token');
    expect(requester.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });
});
