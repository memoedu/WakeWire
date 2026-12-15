import { describe, expect, it } from "vitest";
import { requireAuthorApproval, reviewAction } from "./platform-review.js";
import type { ArticleDraft } from "./remnote-zhihu.js";

describe("platform review", () => {
  it("sends scheduled and workbench runs exclusively to cloud draft audit", () => {
    for (const action of ["tick", "run", "audit"]) expect(reviewAction(action)).toBe("audit");
    expect(reviewAction("publish-now")).toBe("publish-now");
  });
  it("does not accept machine readiness, including older prepared drafts", () => {
    const ready = { status: "ready", draftId: "123" } as ArticleDraft;
    expect(() => requireAuthorApproval(undefined)).toThrow();
    expect(() => requireAuthorApproval({ ...ready, reviewMode: "automatic" })).toThrow();
    expect(() => requireAuthorApproval({ ...ready, status: "review" })).toThrow();
    expect(() => requireAuthorApproval(ready)).not.toThrow();
  });
});
