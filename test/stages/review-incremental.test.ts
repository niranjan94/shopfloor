import { describe, expect, it, vi } from "vitest";
import type { AgentAdapter, RunStageArgs } from "../../src/agents/adapter.js";
import { RUNNERS } from "../../src/runners.js";
import type { StageContext } from "../../src/stages/_shared/context.js";
import { aggregateFindings } from "../../src/stages/review/aggregate.js";
import type {
  LensResult,
  ReviewComment,
} from "../../src/stages/review/decision.js";
import { SHOPFLOOR_REVIEW_MARKER } from "../../src/stages/review/format.js";
import {
  type CompareResult,
  deltaDiffCommand,
  encodeReviewState,
  type PriorFinding,
  parseReviewState,
  planReviewScope,
  type ReviewRow,
  selectBaseline,
} from "../../src/stages/review/incremental.js";
import type { LensOutcome } from "../../src/stages/review/runner.js";
import { baseConfig } from "../_harness/config.js";
import { asAdapter, makeMockGithub } from "../github/_mock-github.js";

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

function finding(
  id: string,
  category: PriorFinding["category"],
  overrides: Partial<PriorFinding> = {},
): PriorFinding {
  return {
    id,
    path: "src/x.ts",
    line: 2,
    side: "RIGHT",
    category,
    confidence: 90,
    body: `${category} problem ${id}\nmore detail`,
    ...overrides,
  };
}

function botReview(
  overrides: Partial<ReviewRow> & { stateBlock?: string | null } = {},
): ReviewRow {
  const { stateBlock, ...rest } = overrides;
  const block =
    stateBlock === undefined
      ? encodeReviewState({ sha: BASE_SHA, open: [] })
      : stateBlock;
  return {
    id: 1,
    body: [SHOPFLOOR_REVIEW_MARKER, "summary", ...(block ? [block] : [])].join(
      "\n",
    ),
    commit_id: BASE_SHA,
    state: "changes_requested",
    submitted_at: "2026-12-20T10:00:00Z",
    ...rest,
  };
}

describe("review state block", () => {
  it("round-trips the reviewed sha and open findings", () => {
    const open = [finding("f1", "bug"), finding("f2", "security")];
    const block = encodeReviewState({ sha: BASE_SHA, open });
    expect(block).toMatch(/^<!-- shopfloor-review-state:[A-Za-z0-9+/=]+ -->$/);
    expect(
      parseReviewState(`${SHOPFLOOR_REVIEW_MARKER}\nx\n\n${block}`),
    ).toEqual({ sha: BASE_SHA, open });
  });

  it("trims stored finding bodies", () => {
    const block = encodeReviewState({
      sha: BASE_SHA,
      open: [finding("f1", "bug", { body: "x".repeat(5000) })],
    });
    const parsed = parseReviewState(block ?? "");
    expect(parsed?.open[0]?.body.length).toBe(600);
  });

  it("returns null when the state would not fit in a review body", () => {
    const open = Array.from({ length: 200 }, (_, i) =>
      finding(`f${i}`, "bug", { body: "y".repeat(600) }),
    );
    expect(encodeReviewState({ sha: BASE_SHA, open })).toBeNull();
  });

  it("ignores missing or malformed state", () => {
    expect(parseReviewState("no state here")).toBeNull();
    expect(
      parseReviewState("<!-- shopfloor-review-state:bm90IGpzb24= -->"),
    ).toBeNull();
    const wrongShape = Buffer.from(JSON.stringify({ v: 2 })).toString("base64");
    expect(
      parseReviewState(`<!-- shopfloor-review-state:${wrongShape} -->`),
    ).toBeNull();
  });
});

describe("selectBaseline (which commit was last reviewed)", () => {
  it("has no baseline when the bot never reviewed the PR", () => {
    expect(selectBaseline([])).toEqual({
      kind: "none",
      reason: "no_prior_review",
    });
    // A human review that happens to quote text is not a Shopfloor review.
    expect(
      selectBaseline([botReview({ body: "LGTM <!-- shopfloor-review -->" })]),
    ).toEqual({ kind: "none", reason: "no_prior_review" });
  });

  it("takes the SHA and open findings from the latest Shopfloor verdict", () => {
    const older = botReview({
      id: 1,
      submitted_at: "2026-12-20T09:00:00Z",
      commit_id: "c".repeat(40),
      stateBlock: encodeReviewState({ sha: "c".repeat(40), open: [] }),
    });
    const latest = botReview({
      id: 2,
      submitted_at: "2026-12-20T10:00:00Z",
      stateBlock: encodeReviewState({
        sha: BASE_SHA,
        open: [finding("f1", "bug")],
      }),
    });
    expect(selectBaseline([latest, older])).toEqual({
      kind: "baseline",
      sha: BASE_SHA,
      open: [finding("f1", "bug")],
    });
  });

  it("skips errored runs (COMMENT reviews), which reviewed nothing", () => {
    const verdict = botReview({ id: 1, submitted_at: "2026-12-20T09:00:00Z" });
    const errored = botReview({
      id: 2,
      state: "commented",
      submitted_at: "2026-12-20T11:00:00Z",
      commit_id: "d".repeat(40),
      stateBlock: null,
    });
    const result = selectBaseline([verdict, errored]);
    expect(result).toMatchObject({ kind: "baseline", sha: BASE_SHA });
  });

  it("does not walk past a latest verdict that has no state block", () => {
    // e.g. the latest review had a failed lens, or predates incremental mode.
    // Walking back would silently drop that review's findings.
    const older = botReview({ id: 1, submitted_at: "2026-12-20T09:00:00Z" });
    const latest = botReview({
      id: 2,
      submitted_at: "2026-12-20T10:00:00Z",
      commit_id: HEAD_SHA,
      stateBlock: null,
    });
    expect(selectBaseline([older, latest])).toEqual({
      kind: "none",
      reason: "prior_review_has_no_state",
    });
  });

  it("does not trust a state block whose SHA differs from the review commit", () => {
    expect(selectBaseline([botReview({ commit_id: "e".repeat(40) })])).toEqual({
      kind: "none",
      reason: "prior_review_has_no_state",
    });
  });

  it("falls back when a human dismissed the latest Shopfloor review", () => {
    expect(selectBaseline([botReview({ state: "dismissed" })])).toEqual({
      kind: "none",
      reason: "prior_review_dismissed",
    });
  });
});

describe("planReviewScope", () => {
  function input(
    overrides: Partial<Parameters<typeof planReviewScope>[0]> = {},
    compareResult: CompareResult | Error = {
      status: "ahead",
      files: [{ filename: "src/x.ts", additions: 10, deletions: 5 }],
    },
  ) {
    const compare = vi.fn(async () => {
      if (compareResult instanceof Error) throw compareResult;
      return compareResult;
    });
    return {
      compare,
      args: {
        action: "synchronize",
        headSha: HEAD_SHA,
        prFiles: ["src/x.ts", "src/y.ts"],
        maxLines: 400,
        listReviews: async () => [botReview()],
        compare,
        ...overrides,
      },
    };
  }

  it("reviews only the delta on a synchronize push after a complete review", async () => {
    const { args, compare } = input();
    const plan = await planReviewScope(args);
    expect(compare).toHaveBeenCalledWith(BASE_SHA, HEAD_SHA);
    expect(plan).toEqual({
      scope: "incremental",
      baselineSha: BASE_SHA,
      headSha: HEAD_SHA,
      priorFindings: [],
      deltaFiles: ["src/x.ts"],
      deltaLines: 15,
      narrowed: false,
    });
  });

  it.each([
    "opened",
    "reopened",
    "ready_for_review",
    "edited",
  ])("runs a full review on %s", async (action) => {
    const { args, compare } = input({ action });
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: `event_${action}`,
    });
    expect(compare).not.toHaveBeenCalled();
  });

  it("runs a full review when there is no prior Shopfloor review", async () => {
    const { args } = input({ listReviews: async () => [] });
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: "no_prior_review",
    });
  });

  it.each([
    "diverged",
    "behind",
  ])("runs a full review after a force-push or rebase (compare status %s)", async (status) => {
    const { args } = input({}, { status, files: [] });
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: `baseline_not_ancestor_${status}`,
    });
  });

  it("runs a full review when the reviewed commit is gone (compare 404)", async () => {
    const { args } = input({}, new Error("Not Found"));
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: "compare_failed: Not Found",
    });
  });

  it("runs a full review on a re-run of the already-reviewed commit", async () => {
    const { args } = input({ headSha: BASE_SHA });
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: "baseline_is_head",
    });
  });

  it("stays incremental at exactly the line threshold and goes full above it", async () => {
    const at = input(
      {},
      {
        status: "ahead",
        files: [{ filename: "src/x.ts", additions: 300, deletions: 100 }],
      },
    );
    expect((await planReviewScope(at.args)).scope).toBe("incremental");

    const over = input(
      {},
      {
        status: "ahead",
        files: [{ filename: "src/x.ts", additions: 300, deletions: 101 }],
      },
    );
    expect(await planReviewScope(over.args)).toEqual({
      scope: "full",
      reason: "delta_too_large_lines_401_over_400",
    });
  });

  it("runs a full review when the compare hits GitHub's 300-file cap", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({
      filename: `f${i}.ts`,
      additions: 0,
      deletions: 0,
    }));
    const { args } = input(
      { prFiles: files.map((f) => f.filename) },
      { status: "ahead", files },
    );
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: "delta_too_large_files",
    });
  });

  it("ignores files only a base-branch merge touched, and narrows the diff", async () => {
    const { args } = input(
      {},
      {
        status: "ahead",
        files: [
          { filename: "src/x.ts", additions: 4, deletions: 0 },
          // Not in the PR diff: brought in by merging the base branch.
          { filename: "vendor/huge.js", additions: 5000, deletions: 0 },
        ],
      },
    );
    const plan = await planReviewScope(args);
    expect(plan).toMatchObject({
      scope: "incremental",
      deltaFiles: ["src/x.ts"],
      deltaLines: 4,
      narrowed: true,
    });
  });

  it("runs a full review when the delta touches no PR file", async () => {
    const { args } = input(
      {},
      {
        status: "ahead",
        files: [{ filename: "vendor/huge.js", additions: 1, deletions: 0 }],
      },
    );
    expect(await planReviewScope(args)).toEqual({
      scope: "full",
      reason: "delta_outside_pr_files",
    });
  });

  it("carries the baseline's open findings into the plan", async () => {
    const open = [finding("f1", "bug")];
    const { args } = input({
      listReviews: async () => [
        botReview({ stateBlock: encodeReviewState({ sha: BASE_SHA, open }) }),
      ],
    });
    const plan = await planReviewScope(args);
    expect(plan.scope === "incremental" && plan.priorFindings).toEqual(open);
  });
});

describe("deltaDiffCommand", () => {
  const plan = {
    scope: "incremental" as const,
    baselineSha: BASE_SHA,
    headSha: HEAD_SHA,
    priorFindings: [],
    deltaFiles: ["src/a.ts", "it's here.ts"],
    deltaLines: 3,
    narrowed: false,
  };

  it("diffs the two commits", () => {
    expect(deltaDiffCommand(plan)).toBe(`git diff '${BASE_SHA}' '${HEAD_SHA}'`);
  });

  it("narrows to the PR's files with every path single-quoted", () => {
    expect(deltaDiffCommand({ ...plan, narrowed: true })).toBe(
      `git diff '${BASE_SHA}' '${HEAD_SHA}' -- 'src/a.ts' 'it'\\''s here.ts'`,
    );
  });
});

const patch = `@@ -1,1 +1,3 @@
-old line
+new line a
+new line b
+new line c
`;

function lens(
  name: LensOutcome["lens"],
  decision: Partial<LensResult> = {},
): LensOutcome {
  return {
    lens: name,
    decision: {
      verdict: "clean",
      summary: `${name} ok`,
      comments: [],
      prior_findings: [],
      ...decision,
    },
    error: null,
  };
}

function allClean(
  overrides: Partial<Record<LensOutcome["lens"], LensOutcome>> = {},
): LensOutcome[] {
  return (["compliance", "bugs", "security", "smells"] as const).map(
    (n) => overrides[n] ?? lens(n),
  );
}

function aggregate(
  outcomes: LensOutcome[],
  priorFindings: PriorFinding[],
  opts: { recordState?: boolean } = {},
) {
  return aggregateFindings({
    outcomes,
    patches: [{ filename: "src/x.ts", patch }],
    currentIteration: 0,
    maxIterations: Number.POSITIVE_INFINITY,
    confidenceThreshold: 60,
    incremental: { baselineSha: BASE_SHA, deltaLines: 12, priorFindings },
    ...(opts.recordState === false
      ? {}
      : { recordState: { headSha: HEAD_SHA } }),
  });
}

function stateOf(body: string) {
  return parseReviewState(body);
}

describe("aggregateFindings: carried-over findings and verdict", () => {
  const priorBug = finding("f1", "bug");

  it("keeps changes requested while a prior finding is still open", () => {
    const result = aggregate(
      allClean({
        bugs: lens("bugs", {
          prior_findings: [{ id: "f1", status: "open" }],
        }),
      }),
      [priorBug],
    );
    expect(result.kind).toBe("request_changes");
    if (result.kind !== "request_changes") return;
    expect(result.body).toContain("1 issue to address");
    expect(result.body).toContain(
      "**1 issue from earlier reviews is still open**",
    );
    expect(result.body).toContain("`src/x.ts:2` (Bug): bug problem f1");
    expect(result.body).toContain("Incremental review: the 12 changed lines");
    // Not re-posted inline: it is already on the earlier review.
    expect(result.anchoredComments).toHaveLength(0);
    expect(stateOf(result.body)).toEqual({ sha: HEAD_SHA, open: [priorBug] });
  });

  it("approves once the owning lens marks every prior finding fixed and nothing new is found", () => {
    const result = aggregate(
      allClean({
        bugs: lens("bugs", {
          prior_findings: [{ id: "f1", status: "fixed" }],
        }),
      }),
      [priorBug],
    );
    expect(result.kind).toBe("approve");
    if (result.kind !== "approve") return;
    expect(result.body.startsWith(SHOPFLOOR_REVIEW_MARKER)).toBe(true);
    expect(result.body).toContain("1 earlier issue is now fixed");
    expect(stateOf(result.body)).toEqual({ sha: HEAD_SHA, open: [] });
  });

  it("treats a prior finding the owning lens did not mention as still open", () => {
    const result = aggregate(allClean(), [priorBug]);
    expect(result.kind).toBe("request_changes");
  });

  it("ignores a 'fixed' claim from a lens that does not own the finding's category", () => {
    const result = aggregate(
      allClean({
        smells: lens("smells", {
          prior_findings: [{ id: "f1", status: "fixed" }],
        }),
      }),
      [priorBug],
    );
    expect(result.kind).toBe("request_changes");
  });

  it("keeps a prior finding open when its owning lens is blocked, and records no state", () => {
    const result = aggregate(
      allClean({
        bugs: lens("bugs", {
          verdict: "blocked",
          summary: "git diff failed",
          prior_findings: [{ id: "f1", status: "fixed" }],
        }),
      }),
      [priorBug],
    );
    expect(result.kind).toBe("request_changes");
    if (result.kind !== "request_changes") return;
    expect(result.body).toContain("still open");
    // Incomplete review: the next push must not use it as a baseline.
    expect(stateOf(result.body)).toBeNull();
  });

  it("keeps a prior finding open when its owning lens fails, and records no state", () => {
    const result = aggregate(
      allClean({
        bugs: {
          lens: "bugs",
          decision: null,
          error: { kind: "agent_timeout", message: "timed out" },
        },
      }),
      [priorBug],
    );
    expect(result.kind).toBe("request_changes");
    if (result.kind !== "request_changes") return;
    expect(result.body).toContain("still open");
    expect(stateOf(result.body)).toBeNull();
  });

  it("requests changes for a new finding in the delta and stores it for the next push", () => {
    const newBug: ReviewComment = {
      path: "src/x.ts",
      line: 3,
      side: "RIGHT",
      body: "off by one in the new loop",
      confidence: 90,
      category: "bug",
    };
    const result = aggregate(
      allClean({
        bugs: lens("bugs", {
          verdict: "issues_found",
          comments: [newBug],
          prior_findings: [{ id: "f1", status: "fixed" }],
        }),
      }),
      [priorBug],
    );
    expect(result.kind).toBe("request_changes");
    if (result.kind !== "request_changes") return;
    expect(result.anchoredComments).toEqual([newBug]);
    expect(result.body).toContain("1 issue to address");
    expect(result.body).toContain("1 earlier issue is now fixed");
    expect(result.body).not.toContain("still open");
    const state = stateOf(result.body);
    expect(state?.open).toHaveLength(1);
    expect(state?.open[0]).toMatchObject({
      path: "src/x.ts",
      line: 3,
      category: "bug",
      body: "off by one in the new loop",
    });
    expect(state?.open[0]?.id).toBe(`${HEAD_SHA.slice(0, 12)}-1`);
  });

  it("counts new and still-open findings together in the headline", () => {
    const result = aggregate(
      allClean({
        security: lens("security", {
          verdict: "issues_found",
          comments: [
            {
              path: "src/x.ts",
              line: 2,
              side: "RIGHT",
              body: "token logged",
              confidence: 95,
              category: "security",
            },
          ],
        }),
      }),
      [priorBug],
    );
    expect(result.kind === "request_changes" && result.body).toContain(
      "2 issues to address",
    );
  });

  it("writes no state block when recordState is unset", () => {
    const result = aggregate(allClean(), [], { recordState: false });
    expect(result.kind).toBe("approve");
    if (result.kind !== "approve") return;
    expect(result.body).not.toContain("shopfloor-review-state");
  });

  it("leaves the default (full scope) review body exactly as before", () => {
    const result = aggregateFindings({
      outcomes: allClean(),
      patches: [],
      currentIteration: 0,
      maxIterations: 3,
      confidenceThreshold: 60,
    });
    expect(result).toEqual({
      kind: "approve",
      body: [
        SHOPFLOOR_REVIEW_MARKER,
        "✅ **Shopfloor review passed.** No issues found.",
        "",
        "<sub>Checked: compliance · bugs · security · code smells</sub>",
      ].join("\n"),
      successfulLenses: 4,
    });
  });
});

// Records every runStage call so the test can assert on the prompt, schema,
// model and effort each lens received.
class RecordingAgent implements AgentAdapter {
  calls: Array<RunStageArgs<unknown>> = [];
  constructor(private readonly decision: unknown) {}
  async runStage<T>(args: RunStageArgs<T>): Promise<T> {
    this.calls.push(args as RunStageArgs<unknown>);
    return args.decisionSchema.parse(this.decision);
  }
}

describe("review runner with review_scope", () => {
  function setup(opts: {
    scope: "full" | "incremental";
    action?: string;
    reviews?: ReviewRow[];
    compare?: CompareResult;
    fetchFails?: boolean;
    incrementalModel?: string | null;
    incrementalEffort?: "low" | "medium" | null;
    decision?: unknown;
  }) {
    const mg = makeMockGithub();
    mg.listChangedFilePatches.mockResolvedValue([
      { filename: "src/x.ts", patch, status: "modified" },
    ]);
    mg.listAllPrReviews.mockResolvedValue(opts.reviews ?? [botReview()]);
    mg.compareCommits.mockResolvedValue(
      opts.compare ?? {
        status: "ahead",
        files: [{ filename: "src/x.ts", additions: 3, deletions: 1 }],
      },
    );
    const gitOps = {
      prepareImplCheckout: vi.fn(),
      pushImplCommits: vi.fn(),
      prepareReviewBase: vi.fn().mockResolvedValue(undefined),
      prepareReviewDelta: opts.fetchFails
        ? vi.fn().mockRejectedValue(new Error("fetch refused"))
        : vi.fn().mockResolvedValue(undefined),
    };
    const agent = new RecordingAgent(
      opts.decision ?? { verdict: "clean", summary: "ok", comments: [] },
    );
    const ctx: StageContext = {
      event: { action: opts.action ?? "synchronize" } as never,
      repo: { owner: "octo", name: "demo" },
      defaultBranch: "main",
      decision: { stage: "review" },
      pr: {
        number: 100,
        title: "feat: x",
        body: "PR body",
        headRef: "feature",
        headSha: HEAD_SHA,
        baseRef: "main",
      },
      github: asAdapter(mg),
      reviewGithub: null,
      agent,
      audit: vi.fn(),
      config: {
        ...baseConfig,
        reviewScope: opts.scope,
        reviewIncrementalModel: opts.incrementalModel ?? null,
        reviewIncrementalEffort: opts.incrementalEffort ?? null,
      },
      runId: "r1",
      reviewOnly: true,
      gitOps,
    };
    return { ctx, mg, agent, gitOps };
  }

  it("default full scope never looks for a baseline and sends the full-PR prompt", async () => {
    const { ctx, mg, agent, gitOps } = setup({ scope: "full" });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    expect(mg.listAllPrReviews).not.toHaveBeenCalled();
    expect(mg.compareCommits).not.toHaveBeenCalled();
    expect(gitOps.prepareReviewDelta).not.toHaveBeenCalled();
    expect(agent.calls).toHaveLength(4);
    for (const call of agent.calls) {
      expect(call.userPrompt).toContain("git diff 'origin/main' HEAD");
      expect(call.userPrompt).not.toContain("INCREMENTAL");
    }
    const posted = mg.postReview.mock.calls[0]?.[0] as { body: string };
    expect(posted.body).not.toContain("shopfloor-review-state");
  });

  it("incremental scope reviews only the delta and records state for the next push", async () => {
    const { ctx, mg, agent, gitOps } = setup({ scope: "incremental" });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    expect(gitOps.prepareReviewDelta).toHaveBeenCalledWith({
      shas: [BASE_SHA, HEAD_SHA],
    });
    expect(agent.calls).toHaveLength(4);
    for (const call of agent.calls) {
      expect(call.userPrompt).toContain("INCREMENTAL re-review");
      expect(call.userPrompt).toContain(`git diff '${BASE_SHA}' '${HEAD_SHA}'`);
      expect(call.userPrompt).toContain("4 changed lines");
    }
    const posted = mg.postReview.mock.calls[0]?.[0] as {
      event: string;
      body: string;
    };
    expect(posted.event).toBe("APPROVE");
    expect(parseReviewState(posted.body)).toEqual({ sha: HEAD_SHA, open: [] });
  });

  it("hands each lens only the prior findings in its own category", async () => {
    const open = [finding("f-bug", "bug"), finding("f-sec", "security")];
    const { ctx, agent } = setup({
      scope: "incremental",
      reviews: [
        botReview({ stateBlock: encodeReviewState({ sha: BASE_SHA, open }) }),
      ],
    });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    const prompts = agent.calls.map((c) => c.userPrompt);
    expect(prompts.filter((p) => p.includes('"id":"f-bug"'))).toHaveLength(1);
    expect(prompts.filter((p) => p.includes('"id":"f-sec"'))).toHaveLength(1);
  });

  it("applies the lighter incremental model and effort only to incremental runs", async () => {
    const inc = setup({
      scope: "incremental",
      incrementalModel: "claude-sonnet-4-6",
      incrementalEffort: "medium",
    });
    await RUNNERS.review.execute(inc.ctx, { stage: "review" });
    for (const call of inc.agent.calls) {
      expect(call.model).toBe("claude-sonnet-4-6");
      expect(call.effort).toBe("medium");
    }

    // Same config, but an `opened` event: full review on the normal models.
    const full = setup({
      scope: "incremental",
      action: "opened",
      incrementalModel: "claude-sonnet-4-6",
      incrementalEffort: "medium",
    });
    await RUNNERS.review.execute(full.ctx, { stage: "review" });
    for (const call of full.agent.calls) {
      expect(call.model).toBe(baseConfig.reviewModels.bugs);
      expect(call.effort).toBe("high");
      expect(call.userPrompt).not.toContain("INCREMENTAL");
    }
    // A full run in incremental mode still records state for the next push.
    const posted = full.mg.postReview.mock.calls[0]?.[0] as { body: string };
    expect(parseReviewState(posted.body)).toEqual({ sha: HEAD_SHA, open: [] });
  });

  it("falls back to a full review after a force-push", async () => {
    const { ctx, agent, gitOps } = setup({
      scope: "incremental",
      compare: { status: "diverged", files: [] },
    });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    expect(gitOps.prepareReviewDelta).not.toHaveBeenCalled();
    for (const call of agent.calls) {
      expect(call.userPrompt).not.toContain("INCREMENTAL");
    }
  });

  it("falls back to a full review when the delta is over the line threshold", async () => {
    const { ctx, agent } = setup({
      scope: "incremental",
      compare: {
        status: "ahead",
        files: [{ filename: "src/x.ts", additions: 500, deletions: 0 }],
      },
    });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    for (const call of agent.calls) {
      expect(call.userPrompt).not.toContain("INCREMENTAL");
    }
  });

  it("falls back to a full review when the commits cannot be fetched", async () => {
    const { ctx, agent } = setup({ scope: "incremental", fetchFails: true });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    for (const call of agent.calls) {
      expect(call.userPrompt).not.toContain("INCREMENTAL");
    }
  });

  it("keeps changes requested on an incremental push while an earlier finding stays open", async () => {
    const { ctx, mg } = setup({
      scope: "incremental",
      reviews: [
        botReview({
          stateBlock: encodeReviewState({
            sha: BASE_SHA,
            open: [finding("f1", "bug")],
          }),
        }),
      ],
      // Every lens returns clean on the delta and says nothing about f1.
    });
    await RUNNERS.review.execute(ctx, { stage: "review" });
    const posted = mg.postReview.mock.calls[0]?.[0] as {
      event: string;
      body: string;
    };
    expect(posted.event).toBe("REQUEST_CHANGES");
    expect(posted.body).toContain("still open");
    expect(parseReviewState(posted.body)?.open.map((f) => f.id)).toEqual([
      "f1",
    ]);
  });
});
