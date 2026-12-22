import { z } from "zod";

export const LensName = z.enum(["compliance", "bugs", "security", "smells"]);
export type LensName = z.infer<typeof LensName>;

export const Category = z.enum(["compliance", "bug", "security", "smell"]);
export type Category = z.infer<typeof Category>;

// Mirrors v1's ReviewerOutput shape so the v1 lens prompts can be ported
// verbatim. The aggregator does dedupe, confidence filtering, and diff
// partitioning -- the schema does not enforce blockers/severity buckets.
export const ReviewComment = z.object({
  path: z.string().min(1),
  line: z.number().int().nonnegative(),
  side: z.enum(["LEFT", "RIGHT"]),
  start_line: z.number().int().nonnegative().optional(),
  start_side: z.enum(["LEFT", "RIGHT"]).optional(),
  body: z.string().min(1),
  confidence: z.number().int().min(0).max(100),
  category: Category,
});
export type ReviewComment = z.infer<typeof ReviewComment>;

// `blocked` is distinct from `clean`: it means the lens could not inspect the
// diff at all (e.g. the read-only git/Read commands failed in the sandbox), so
// its silence is not evidence of correctness. The aggregator never approves on
// a blocked lens. `clean` asserts the lens looked and found nothing.
export const LensDecision = z.object({
  verdict: z.enum(["clean", "issues_found", "blocked"]),
  summary: z.string().min(1),
  comments: z.array(ReviewComment).default([]),
});
export type LensDecision = z.infer<typeof LensDecision>;

// Incremental re-review (review_scope: incremental). The lens reviews only the
// commits since the last complete Shopfloor review and also reports, for each
// open finding it was handed from that review, whether the new head fixes it.
// A separate schema so full reviews keep the exact structured-output contract
// they had before; `prior_findings` exists only on incremental runs.
export const PriorFindingStatus = z.object({
  id: z.string().min(1),
  status: z.enum(["fixed", "open"]),
});
export type PriorFindingStatus = z.infer<typeof PriorFindingStatus>;

export const IncrementalLensDecision = LensDecision.extend({
  prior_findings: z.array(PriorFindingStatus).default([]),
});
export type IncrementalLensDecision = z.infer<typeof IncrementalLensDecision>;

// What a lens runner hands the aggregator: a plain LensDecision on full runs,
// plus `prior_findings` on incremental runs.
export type LensResult = LensDecision & {
  prior_findings?: PriorFindingStatus[];
};

// The comment category each lens owns. Also decides which lens judges whether
// a carried-over finding is fixed on an incremental run.
export const LENS_CATEGORY: Record<LensName, Category> = {
  compliance: "compliance",
  bugs: "bug",
  security: "security",
  smells: "smell",
};
