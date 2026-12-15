import type { ArticleDraft } from "./remnote-zhihu.js";

// All scheduled slots and the workbench's normal run are draft-only.
export function reviewAction(action: string | undefined) {
  return action === "tick" || action === "run" ? "audit" : action;
}

export function requireAuthorApproval(draft: ArticleDraft | undefined) {
  if (!draft?.draftId || draft.status !== "ready" || draft.reviewMode === "automatic")
    throw new Error("approve the exact cloud draft after author review before publish-now");
}
