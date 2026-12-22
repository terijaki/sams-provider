import { describe, expect, it } from "bun:test";
import {
  isEphemeralBranchStack,
  shouldDeployMonitoringStack,
} from "./cdk-deploy";

describe("shouldDeployMonitoringStack", () => {
  it("always deploys in prod", () => {
    expect(
      shouldDeployMonitoringStack({ isProd: true, branch: "feature" }),
    ).toBe(true);
  });

  it("deploys shared-dev when the branch is empty", () => {
    expect(shouldDeployMonitoringStack({ isProd: false, branch: "" })).toBe(
      true,
    );
  });

  it("skips feature-branch deploys in the dev account", () => {
    expect(
      shouldDeployMonitoringStack({ isProd: false, branch: "feature" }),
    ).toBe(false);
  });
});

describe("isEphemeralBranchStack", () => {
  it("is true for non-prod feature branches", () => {
    expect(isEphemeralBranchStack({ isProd: false, branch: "feat-x" })).toBe(
      true,
    );
  });

  it("is false for prod and shared-dev", () => {
    expect(isEphemeralBranchStack({ isProd: true, branch: "feat-x" })).toBe(
      false,
    );
    expect(isEphemeralBranchStack({ isProd: false, branch: "" })).toBe(false);
  });
});
