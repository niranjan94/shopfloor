import * as core from "@actions/core";
import { z } from "zod";
import type { StageContext } from "../_shared/context.js";
import { Category } from "./decision.js";
import { SHOPFLOOR_REVIEW_MARKER } from "./format.js";

// Incremental re-review (review_scope: incremental).
//
// A complete Shopfloor review (every lens returned a verdict, none blocked)
// records a hidden state block at the end of its body: the commit it reviewed
// and the findings still open at that commit. On the next `synchronize` push
// the lenses review only the change from that commit to the new head, and are
// handed the open findings to mark fixed or still open. Anything this module
// cannot establish with certainty falls back to a full review, which is exactly
// today's behaviour.

// An open finding carried from one review to the next. `line` refers to the
// commit the earlier review ran against; the lens re-locates it at head.
export const PriorFinding = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  line: z.number().int().nonnegative(),
  side: z.enum(["LEFT", "RIGHT"]),
  category: Category,
  confidence: z.number().int().min(0).max(100),
  body: z.string(),
});
export type PriorFinding = z.infer<typeof PriorFinding>;

const ReviewState = z.object({
  v: z.literal(1),
  sha: z.string().min(1),
  open: z.array(PriorFinding),
});
export type ReviewState = Omit<z.infer<typeof ReviewState>, "v">;

const STATE_RE = /<!-- shopfloor-review-state:([A-Za-z0-9+/=]+) -->/;
// Each finding's body is trimmed before it is stored: the full text already
// lives in the earlier inline comment, and the lens only needs enough to
// recognise the problem.
const MAX_STORED_BODY_CHARS = 600;
// GitHub caps a review body at 65,536 characters. Leave ample room for the
// visible summary; a state block that would not fit is omitted, which makes the
// next push fall back to a full review.
const MAX_STATE_CHARS = 40_000;
// GitHub's compare endpoint returns at most 300 files. A delta that hits the
// cap is incomplete, so it is treated as too large to review incrementally.
const COMPARE_FILE_CAP = 300;

// Returns the hidden HTML comment to append to a review body, or null when it
// would be too large to store (the next push then runs a full review).
export function encodeReviewState(state: ReviewState): string | null {
  const payload = {
    v: 1 as const,
    sha: state.sha,
    open: state.open.map((f) => ({
      ...f,
      body: f.body.slice(0, MAX_STORED_BODY_CHARS),
    })),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64",
  );
  if (encoded.length > MAX_STATE_CHARS) return null;
  return `<!-- shopfloor-review-state:${encoded} -->`;
}

export function parseReviewState(body: string): ReviewState | null {
  const encoded = body.match(STATE_RE)?.[1];
  if (!encoded) return null;
  try {
    const json: unknown = JSON.parse(
      Buffer.from(encoded, "base64").toString("utf8"),
    );
    const parsed = ReviewState.safeParse(json);
    if (!parsed.success) return null;
    return { sha: parsed.data.sha, open: parsed.data.open };
  } catch {
    return null;
  }
}

export interface ReviewRow {
  id: number;
  body: string;
  commit_id: string;
  state: string;
  submitted_at: string | null;
}

export type BaselineResult =
  | { kind: "baseline"; sha: string; open: PriorFinding[] }
  | { kind: "none"; reason: string };

// The baseline is the latest Shopfloor *verdict* review on the PR. Errored runs
// post a COMMENT (state "commented") and are skipped: they reviewed nothing.
// If the latest verdict has no usable state block (it was posted before
// incremental mode was enabled, or a lens failed, or a human dismissed it), we
// do not walk further back: that verdict's findings would be lost, so the
// caller runs a full review instead.
export function selectBaseline(reviews: ReviewRow[]): BaselineResult {
  const verdicts = reviews
    .filter((r) => r.body.startsWith(SHOPFLOOR_REVIEW_MARKER))
    .filter((r) =>
      ["approved", "changes_requested", "dismissed"].includes(r.state),
    )
    .sort((a, b) => {
      const cmp = (b.submitted_at ?? "").localeCompare(a.submitted_at ?? "");
      return cmp !== 0 ? cmp : b.id - a.id;
    });
  const latest = verdicts[0];
  if (!latest) return { kind: "none", reason: "no_prior_review" };
  if (latest.state === "dismissed") {
    return { kind: "none", reason: "prior_review_dismissed" };
  }
  const state = parseReviewState(latest.body);
  if (!state || state.sha !== latest.commit_id) {
    return { kind: "none", reason: "prior_review_has_no_state" };
  }
  return { kind: "baseline", sha: state.sha, open: state.open };
}

export interface CompareResult {
  status: string;
  files: Array<{ filename: string; additions: number; deletions: number }>;
}

export type ReviewScopePlan =
  | { scope: "full"; reason: string }
  | {
      scope: "incremental";
      baselineSha: string;
      headSha: string;
      priorFindings: PriorFinding[];
      // Files changed since the baseline that are still part of the PR diff.
      deltaFiles: string[];
      deltaLines: number;
      // True when the compare also touched files outside the PR diff (for
      // example a merge from the base branch); the lens diff is then narrowed
      // to deltaFiles.
      narrowed: boolean;
    };

export interface PlanReviewScopeInput {
  action: string | undefined;
  headSha: string;
  // Every file in the PR's diff against its base.
  prFiles: string[];
  maxLines: number;
  listReviews: () => Promise<ReviewRow[]>;
  compare: (base: string, head: string) => Promise<CompareResult>;
}

// Pure decision (I/O injected) for whether this run can be incremental.
export async function planReviewScope(
  input: PlanReviewScopeInput,
): Promise<ReviewScopePlan> {
  // Only a push to the PR branch can be reviewed as a delta. opened, reopened,
  // ready_for_review and anything else get the whole PR, as today.
  if (input.action !== "synchronize") {
    return { scope: "full", reason: `event_${input.action ?? "unknown"}` };
  }

  const baseline = selectBaseline(await input.listReviews());
  if (baseline.kind === "none") {
    return { scope: "full", reason: baseline.reason };
  }
  if (baseline.sha === input.headSha) {
    // A re-run on an already-reviewed commit: nothing new to diff, so honour
    // the re-run with a full review.
    return { scope: "full", reason: "baseline_is_head" };
  }

  let cmp: CompareResult;
  try {
    cmp = await input.compare(baseline.sha, input.headSha);
  } catch (err) {
    return {
      scope: "full",
      reason: `compare_failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // "ahead" means the baseline is an ancestor of head. Anything else is a
  // force-push or rebase: the earlier review no longer describes this history.
  if (cmp.status !== "ahead") {
    return { scope: "full", reason: `baseline_not_ancestor_${cmp.status}` };
  }
  if (cmp.files.length >= COMPARE_FILE_CAP) {
    return { scope: "full", reason: "delta_too_large_files" };
  }

  // Drop files that are not in the PR diff any more (only changed by a merge
  // from the base branch, or reverted back to base): they are not this PR's
  // change.
  const prFileSet = new Set(input.prFiles);
  const inPr = cmp.files.filter((f) => prFileSet.has(f.filename));
  if (inPr.length === 0) {
    return { scope: "full", reason: "delta_outside_pr_files" };
  }
  const deltaLines = inPr.reduce((n, f) => n + f.additions + f.deletions, 0);
  if (deltaLines > input.maxLines) {
    return {
      scope: "full",
      reason: `delta_too_large_lines_${deltaLines}_over_${input.maxLines}`,
    };
  }

  return {
    scope: "incremental",
    baselineSha: baseline.sha,
    headSha: input.headSha,
    priorFindings: baseline.open,
    deltaFiles: inPr.map((f) => f.filename),
    deltaLines,
    narrowed: inPr.length !== cmp.files.length,
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// The exact command a lens runs to see the delta. Built here, not by the
// model, so refs and paths are always quoted correctly.
export function deltaDiffCommand(
  plan: Extract<ReviewScopePlan, { scope: "incremental" }>,
): string {
  const refs = `git diff ${shellQuote(plan.baselineSha)} ${shellQuote(plan.headSha)}`;
  if (!plan.narrowed) return refs;
  return `${refs} -- ${plan.deltaFiles.map(shellQuote).join(" ")}`;
}

// Runtime wrapper: reads the PR's reviews, compares commits, fetches both
// commits for the lenses, and logs the decision. Any failure along the way
// degrades to a full review.
export async function resolveReviewScope(
  ctx: StageContext,
  prFiles: string[],
): Promise<ReviewScopePlan> {
  if (!ctx.pr) throw new Error("resolveReviewScope requires ctx.pr");
  const pr = ctx.pr;
  const action = (ctx.event as { action?: string }).action;
  let plan: ReviewScopePlan;
  try {
    plan = await planReviewScope({
      action,
      headSha: pr.headSha,
      prFiles,
      maxLines: ctx.config.reviewIncrementalMaxLines,
      listReviews: () => ctx.github.listAllPrReviews(pr.number),
      compare: (base, head) => ctx.github.compareCommits(base, head),
    });
  } catch (err) {
    plan = {
      scope: "full",
      reason: `scope_check_failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (plan.scope === "incremental" && ctx.gitOps) {
    try {
      await ctx.gitOps.prepareReviewDelta({
        shas: [plan.baselineSha, plan.headSha],
      });
    } catch (err) {
      plan = {
        scope: "full",
        reason: `delta_fetch_failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (plan.scope === "incremental") {
    core.info(
      `Shopfloor review scope: incremental, ${plan.deltaLines} changed line(s) in ${plan.deltaFiles.length} file(s) since ${plan.baselineSha.slice(0, 7)}; ${plan.priorFindings.length} open finding(s) carried over.`,
    );
  } else {
    core.info(`Shopfloor review scope: full (${plan.reason}).`);
  }
  return plan;
}
