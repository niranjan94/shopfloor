import {
  type Category,
  LENS_CATEGORY,
  type LensName,
  type ReviewComment,
} from "./decision.js";
import {
  buildPositionMap,
  type DiffFilePatch,
  partitionCommentsByDiff,
} from "./diff-positions.js";
import {
  CATEGORY_LABEL,
  LENS_LABEL,
  SHOPFLOOR_REVIEW_MARKER,
} from "./format.js";
import { encodeReviewState, type PriorFinding } from "./incremental.js";
import type { LensOutcome } from "./runner.js";

export interface AggregateInput {
  outcomes: LensOutcome[];
  patches: DiffFilePatch[];
  currentIteration: number;
  maxIterations: number;
  confidenceThreshold: number;
  // Consecutive prior review runs that ended in `errored` (read from the PR
  // footer). Defaults to 0. When the incremented count reaches
  // `maxConsecutiveReviewErrors`, the errored outcome escalates so a human is
  // paged instead of the pipeline spinning on a persistent infrastructure
  // failure. Both are irrelevant (0 / infinity) in reviewOnly mode.
  currentErrorCount?: number;
  maxConsecutiveReviewErrors?: number;
  // review_scope: incremental only. Set when this run reviewed just the change
  // since `baselineSha`; `priorFindings` are that review's open findings, each
  // judged fixed or open by the lens that owns its category.
  incremental?: {
    baselineSha: string;
    deltaLines: number;
    priorFindings: PriorFinding[];
  };
  // review_scope: incremental only (full and incremental runs alike). When set,
  // a complete review (no failed or blocked lens) appends a hidden state block
  // recording `headSha` and the findings still open, which the next push uses
  // as its baseline. Unset in the default `full` scope, so the review body is
  // unchanged.
  recordState?: { headSha: string };
}

export type AggregateOutcome =
  | {
      kind: "approve";
      body: string;
      successfulLenses: number;
    }
  | {
      kind: "request_changes";
      body: string;
      anchoredComments: ReviewComment[];
      droppedComments: ReviewComment[];
      nextIteration: number;
      lensWarnings: string[];
    }
  | {
      kind: "iteration_cap";
      maxIterations: number;
    }
  | {
      kind: "errored";
      body: string;
      failures: Array<{ lens: LensName; kind: string; message: string }>;
      // Consecutive errored runs including this one.
      errorCount: number;
      // True once errorCount reaches maxConsecutiveReviewErrors: stop retrying
      // silently and page a human via the review-stuck label.
      escalate: boolean;
    };

function renderLensFailure(f: {
  lens: LensName;
  kind: string;
  message: string;
}): string {
  return `- The ${LENS_LABEL[f.lens]} check did not finish (${f.kind}): ${f.message}`;
}

const SOURCE_CATEGORY = LENS_CATEGORY;

function tokenOverlap(a: string, b: string): number {
  const aSet = new Set(
    a.slice(0, 200).toLowerCase().split(/\W+/).filter(Boolean),
  );
  const bSet = new Set(
    b.slice(0, 200).toLowerCase().split(/\W+/).filter(Boolean),
  );
  if (aSet.size === 0 || bSet.size === 0) return 0;
  let intersection = 0;
  for (const t of aSet) if (bSet.has(t)) intersection++;
  return intersection / Math.min(aSet.size, bSet.size);
}

function dedupeComments(all: ReviewComment[]): ReviewComment[] {
  const keepers: ReviewComment[] = [];
  for (const c of all) {
    const duplicate = keepers.find(
      (k) =>
        k.path === c.path &&
        k.line === c.line &&
        k.side === c.side &&
        tokenOverlap(k.body, c.body) >= 0.75,
    );
    if (duplicate) {
      if (c.confidence > duplicate.confidence) {
        const idx = keepers.indexOf(duplicate);
        keepers[idx] = c;
      }
      continue;
    }
    keepers.push(c);
  }
  return keepers;
}

export function aggregateFindings(input: AggregateInput): AggregateOutcome {
  const succeeded: Array<{
    lens: LensName;
    decision: NonNullable<LensOutcome["decision"]>;
  }> = [];
  const failedLenses: Array<{ lens: LensName; kind: string; message: string }> =
    [];
  for (const o of input.outcomes) {
    if (o.decision) {
      succeeded.push({ lens: o.lens, decision: o.decision });
    } else if (o.error) {
      failedLenses.push({ lens: o.lens, ...o.error });
    }
  }

  const lensWarnings: string[] = [];
  for (const s of succeeded) {
    const expected = SOURCE_CATEGORY[s.lens];
    const outOfScope = s.decision.comments.filter(
      (c) => c.category !== expected,
    );
    if (outOfScope.length > 0) {
      lensWarnings.push(
        `${s.lens} reviewer returned ${outOfScope.length} out-of-scope comment(s) (expected category '${expected}')`,
      );
    }
  }

  // A `blocked` lens ran but could not inspect the diff, so its empty comment
  // set is not evidence of cleanliness. Treat it like a failure: it must not
  // contribute to an approval, and it is surfaced so the cause is visible.
  const blockedLenses = succeeded.filter(
    (s) => s.decision.verdict === "blocked",
  );

  // Every lens failed before returning a verdict (e.g. the Claude CLI never
  // installed, all agents timed out). There is no review result at all, so this
  // is an operational error rather than a "changes requested" verdict. Surface
  // it as such instead of blocking an unevaluated PR with a misleading
  // REQUEST_CHANGES review.
  if (succeeded.length === 0 && failedLenses.length > 0) {
    const errorCount = (input.currentErrorCount ?? 0) + 1;
    const maxErrors =
      input.maxConsecutiveReviewErrors ?? Number.POSITIVE_INFINITY;
    const escalate = errorCount >= maxErrors;
    const closing = escalate
      ? `This has now failed ${errorCount} consecutive times. A human should take over this PR.`
      : "This is an infrastructure error, not a code-review result. The pull request has not been evaluated and will be re-reviewed.";
    const body = [
      SHOPFLOOR_REVIEW_MARKER,
      "⚠️ **Shopfloor review could not complete.** Every reviewer failed before returning a verdict.",
      "",
      closing,
      "",
      "**Reviewer failures:**",
      ...failedLenses.map(renderLensFailure),
    ].join("\n");
    return {
      kind: "errored",
      body,
      failures: failedLenses,
      errorCount,
      escalate,
    };
  }

  const allComments = succeeded.flatMap((s) => s.decision.comments);
  const deduped = dedupeComments(allComments);
  const filtered = deduped.filter(
    (c) => c.confidence >= input.confidenceThreshold,
  );

  // Incremental carry-over. A prior finding counts as fixed only when the lens
  // that owns its category ran, could read the diff, and reported it fixed.
  // Silence, a failed lens or a blocked lens all keep it open.
  const priorFindings = input.incremental?.priorFindings ?? [];
  const fixedPriorIds = new Set<string>();
  for (const s of succeeded) {
    if (s.decision.verdict === "blocked") continue;
    const own = new Set(
      priorFindings
        .filter((f) => f.category === SOURCE_CATEGORY[s.lens])
        .map((f) => f.id),
    );
    for (const st of s.decision.prior_findings ?? []) {
      if (st.status === "fixed" && own.has(st.id)) fixedPriorIds.add(st.id);
    }
  }
  const stillOpenPrior = priorFindings.filter((f) => !fixedPriorIds.has(f.id));

  const allCleanVerdicts =
    succeeded.length > 0 &&
    succeeded.every((s) => s.decision.verdict === "clean");
  const noFilteredComments = filtered.length === 0;
  const noLensFailures = failedLenses.length === 0;
  const noBlockedLenses = blockedLenses.length === 0;

  // Every lens ran and could read the diff, so this review can serve as the
  // next push's incremental baseline.
  const completeReview = noLensFailures && noBlockedLenses;
  const stateBlock = (openNew: ReviewComment[]): string[] => {
    if (!input.recordState || !completeReview) return [];
    const sha = input.recordState.headSha;
    const block = encodeReviewState({
      sha,
      open: [
        ...stillOpenPrior,
        ...openNew.map((c, i) => ({
          id: `${sha.slice(0, 12)}-${i + 1}`,
          path: c.path,
          line: c.line,
          side: c.side,
          category: c.category,
          confidence: c.confidence,
          body: c.body,
        })),
      ],
    });
    return block ? ["", block] : [];
  };
  const scopeNote = input.incremental
    ? `<sub>Incremental review: the ${input.incremental.deltaLines} changed line${
        input.incremental.deltaLines === 1 ? "" : "s"
      } since \`${input.incremental.baselineSha.slice(0, 7)}\`.${
        fixedPriorIds.size > 0
          ? ` ${fixedPriorIds.size} earlier issue${
              fixedPriorIds.size === 1 ? " is" : "s are"
            } now fixed.`
          : ""
      }</sub>`
    : null;

  // Approve only when every lens that ran returned clean AND no failures AND
  // no blocked (could-not-inspect) lenses AND no above-threshold findings
  // survived dedupe. Any lens failure or block forces request-changes so the
  // impl agent at least has a chance to address it. On an incremental run,
  // every carried-over finding must also be fixed.
  if (
    allCleanVerdicts &&
    noFilteredComments &&
    noLensFailures &&
    noBlockedLenses &&
    stillOpenPrior.length === 0
  ) {
    const checked = succeeded.map((s) => LENS_LABEL[s.lens]).join(" · ");
    const body = [
      SHOPFLOOR_REVIEW_MARKER,
      "✅ **Shopfloor review passed.** No issues found.",
      "",
      `<sub>Checked: ${checked}</sub>`,
      ...(scopeNote ? ["", scopeNote] : []),
      ...stateBlock([]),
    ].join("\n");
    return { kind: "approve", body, successfulLenses: succeeded.length };
  }

  const nextIteration = input.currentIteration + 1;
  if (nextIteration > input.maxIterations) {
    return { kind: "iteration_cap", maxIterations: input.maxIterations };
  }

  const positionMap = buildPositionMap(input.patches);
  const { valid: anchored, dropped } = partitionCommentsByDiff(
    filtered,
    positionMap,
  );

  // Open prior findings are already posted inline on earlier reviews; they
  // count toward the headline and are listed in the body, not re-posted.
  const findingCount = filtered.length + stillOpenPrior.length;
  const headline =
    findingCount > 0
      ? `🔧 **Shopfloor review: ${findingCount} issue${
          findingCount === 1 ? "" : "s"
        } to address** (iteration ${nextIteration}/${input.maxIterations})`
      : `🔧 **Shopfloor review: changes requested** (iteration ${nextIteration}/${input.maxIterations})`;

  const bodyParts: string[] = [SHOPFLOOR_REVIEW_MARKER, headline];
  if (scopeNote) {
    bodyParts.push("");
    bodyParts.push(scopeNote);
  }

  // Concrete, anchored findings are explained in the inline comments; point
  // there and give a category breakdown rather than repeating per-lens prose.
  if (anchored.length > 0) {
    bodyParts.push("");
    bodyParts.push(
      `See the ${anchored.length} inline comment${
        anchored.length === 1 ? "" : "s"
      } below for specifics.`,
    );
  }
  if (findingCount > 0) {
    const counts = new Map<Category, number>();
    for (const c of [...filtered, ...stillOpenPrior])
      counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
    bodyParts.push("");
    bodyParts.push("| Category | Count |");
    bodyParts.push("| --- | --- |");
    for (const [category, count] of counts) {
      bodyParts.push(`| ${CATEGORY_LABEL[category]} | ${count} |`);
    }
  }

  // Findings whose line is not in the diff cannot be attached inline, so they
  // would otherwise be invisible. List them with enough detail to act on.
  if (dropped.length > 0) {
    bodyParts.push("");
    bodyParts.push(
      `**${dropped.length} issue${
        dropped.length === 1 ? " falls" : "s fall"
      } outside the changed lines** (so ${
        dropped.length === 1 ? "it" : "they"
      } couldn't be attached inline):`,
    );
    for (const c of dropped) {
      const sideMarker = c.side === "LEFT" ? " (before this change)" : "";
      const firstLine = c.body.split("\n", 1)[0];
      bodyParts.push(
        `- \`${c.path}:${c.line}\`${sideMarker} (${CATEGORY_LABEL[c.category]}): ${firstLine}`,
      );
    }
  }

  if (stillOpenPrior.length > 0) {
    bodyParts.push("");
    bodyParts.push(
      `**${stillOpenPrior.length} issue${
        stillOpenPrior.length === 1 ? "" : "s"
      } from earlier reviews ${
        stillOpenPrior.length === 1 ? "is" : "are"
      } still open** (see the earlier inline comments):`,
    );
    for (const f of stillOpenPrior) {
      const firstLine = f.body.split("\n", 1)[0];
      bodyParts.push(
        `- \`${f.path}:${f.line}\` (${CATEGORY_LABEL[f.category]}): ${firstLine}`,
      );
    }
  }

  // Operational problems: a lens that errored or could not read the diff. These
  // force a re-review, so explain them in plain language.
  if (failedLenses.length > 0 || blockedLenses.length > 0) {
    bodyParts.push("");
    bodyParts.push("**Some checks couldn't complete and will be retried:**");
    for (const f of failedLenses) {
      bodyParts.push(renderLensFailure(f));
    }
    for (const b of blockedLenses) {
      bodyParts.push(
        `- The ${LENS_LABEL[b.lens]} check couldn't read the diff: ${b.decision.summary}`,
      );
    }
  }

  // Nothing concrete survived (a lens flagged a concern below the confidence
  // bar, or only checks-couldn't-complete drove the verdict). Surface the
  // reviewer summaries so the request for changes isn't unexplained.
  if (findingCount === 0) {
    const notes = succeeded.filter(
      (s) => s.decision.verdict === "issues_found",
    );
    if (notes.length > 0) {
      bodyParts.push("");
      bodyParts.push("**Reviewer notes:**");
      for (const s of notes) {
        bodyParts.push(`- ${LENS_LABEL[s.lens]}: ${s.decision.summary}`);
      }
    }
  }

  bodyParts.push(...stateBlock(filtered));

  return {
    kind: "request_changes",
    body: bodyParts.join("\n"),
    anchoredComments: anchored,
    droppedComments: dropped,
    nextIteration,
    lensWarnings,
  };
}
