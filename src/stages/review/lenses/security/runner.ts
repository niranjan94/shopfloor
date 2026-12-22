import type { StageContext } from "../../../_shared/context.js";
import type { LensResult } from "../../decision.js";
import { type LensRunnerArgs, runLens } from "../shared.js";
import SYSTEM from "./prompt.system.md";
import USER_TMPL from "./prompt.user.md.tmpl";
import { securityTools } from "./tools.js";

export async function runSecurityLens(
  ctx: StageContext,
  args: LensRunnerArgs,
): Promise<LensResult> {
  return runLens(ctx, args, {
    lens: "security",
    systemPrompt: SYSTEM,
    userTemplate: USER_TMPL,
    tools: securityTools(ctx),
  });
}
