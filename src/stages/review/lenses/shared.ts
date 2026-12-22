import type { SdkTool } from "../../../tools/types.js";
import type { StageContext } from "../../_shared/context.js";
import { renderTemplate } from "../../_shared/prompts.js";
import {
  IncrementalLensDecision,
  LENS_CATEGORY,
  LensDecision,
  type LensName,
  type LensResult,
} from "../decision.js";
import type { PriorFinding } from "../incremental.js";
import INCREMENTAL_USER_TMPL from "./incremental.user.md.tmpl";

// Present only when review_scope is `incremental` and this push can be
// reviewed as a delta (see review/incremental.ts).
export interface IncrementalLensArgs {
  baselineSha: string;
  headSha: string;
  deltaFiles: string[];
  deltaLines: number;
  deltaDiffCommand: string;
  // Every open finding from the baseline review; each lens is shown only the
  // ones in its own category.
  priorFindings: PriorFinding[];
}

export interface LensRunnerArgs {
  iteration: number;
  baseRef: string;
  changedFiles: string[];
  planFileContents: string;
  issueBody: string;
  previousReviewCommentsJson: string;
  incremental?: IncrementalLensArgs;
}

export function renderLensUserPrompt(
  tpl: string,
  ctx: StageContext,
  args: LensRunnerArgs,
): string {
  if (!ctx.pr) {
    throw new Error("review lens requires ctx.pr");
  }
  return renderTemplate(tpl, {
    repo_owner: ctx.repo.owner,
    repo_name: ctx.repo.name,
    pr_number: ctx.pr.number,
    pr_title: ctx.pr.title,
    pr_body: ctx.pr.body ?? "",
    iteration_count: args.iteration,
    base_ref: args.baseRef,
    changed_files: JSON.stringify(args.changedFiles),
    plan_file_contents: args.planFileContents,
    issue_body: args.issueBody,
    previous_review_comments_json: args.previousReviewCommentsJson,
  });
}

export function renderIncrementalLensUserPrompt(
  ctx: StageContext,
  args: LensRunnerArgs,
  incremental: IncrementalLensArgs,
  lens: LensName,
): string {
  if (!ctx.pr) {
    throw new Error("review lens requires ctx.pr");
  }
  const category = LENS_CATEGORY[lens];
  const own = incremental.priorFindings
    .filter((f) => f.category === category)
    .map((f) => ({
      id: f.id,
      path: f.path,
      line: f.line,
      side: f.side,
      body: f.body,
    }));
  return renderTemplate(INCREMENTAL_USER_TMPL, {
    repo_owner: ctx.repo.owner,
    repo_name: ctx.repo.name,
    pr_number: ctx.pr.number,
    pr_title: ctx.pr.title,
    pr_body: ctx.pr.body ?? "",
    iteration_count: args.iteration,
    base_ref: args.baseRef,
    baseline_sha: incremental.baselineSha,
    head_sha: incremental.headSha,
    delta_files: JSON.stringify(incremental.deltaFiles),
    delta_lines: incremental.deltaLines,
    delta_diff_command: incremental.deltaDiffCommand,
    changed_files: JSON.stringify(args.changedFiles),
    prior_findings_json: JSON.stringify(own),
    plan_file_contents: args.planFileContents,
    issue_body: args.issueBody,
  });
}

export interface LensSpec {
  lens: LensName;
  systemPrompt: string;
  userTemplate: string;
  tools: SdkTool[];
}

// One code path for all four lenses. A full review sends exactly the prompt,
// schema, model and effort it always has. An incremental review swaps in the
// delta prompt, the schema with `prior_findings`, and the optional lighter
// model / effort.
export async function runLens(
  ctx: StageContext,
  args: LensRunnerArgs,
  spec: LensSpec,
): Promise<LensResult> {
  const common = {
    systemPrompt: spec.systemPrompt,
    tools: spec.tools,
    budgetUsd: ctx.config.reviewMaxBudgetUsdPerLens,
    ...(ctx.config.reviewMaxTurnsPerLens !== undefined
      ? { maxTurns: ctx.config.reviewMaxTurnsPerLens }
      : {}),
    timeoutMs: ctx.config.reviewTimeoutMsPerLens,
  };
  if (args.incremental) {
    return ctx.agent.runStage({
      ...common,
      userPrompt: renderIncrementalLensUserPrompt(
        ctx,
        args,
        args.incremental,
        spec.lens,
      ),
      decisionSchema: IncrementalLensDecision,
      model:
        ctx.config.reviewIncrementalModel ?? ctx.config.reviewModels[spec.lens],
      effort:
        ctx.config.reviewIncrementalEffort ??
        ctx.config.reviewEfforts[spec.lens],
    });
  }
  return ctx.agent.runStage({
    ...common,
    userPrompt: renderLensUserPrompt(spec.userTemplate, ctx, args),
    decisionSchema: LensDecision,
    model: ctx.config.reviewModels[spec.lens],
    effort: ctx.config.reviewEfforts[spec.lens],
  });
}
