import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "bun:test";
import { DataStack } from "./data";

describe("DataStack", () => {
  it("creates the SAMS data table and migrations ledger with prod retain policy", () => {
    const app = new App();
    const stack = new DataStack(app, "DataStack-Prod", {
      env: { account: "550271577754", region: "eu-central-1" },
      stackProps: { environment: "prod", branch: "" },
    });
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "sams-provider-data-prod",
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: Match.arrayWith([
        Match.objectLike({ AttributeName: "pk", KeyType: "HASH" }),
        Match.objectLike({ AttributeName: "sk", KeyType: "RANGE" }),
      ]),
    });

    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "sams-provider-migrations-prod",
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        Match.objectLike({ AttributeName: "migrationId", KeyType: "HASH" }),
      ],
    });

    const tables = template.findResources("AWS::DynamoDB::Table");
    for (const resource of Object.values(tables)) {
      expect(resource.DeletionPolicy).toBe("Retain");
      expect(resource.UpdateReplacePolicy).toBe("Retain");
    }
  });

  it("names branch-scoped tables and destroys them on non-prod", () => {
    const app = new App();
    const stack = new DataStack(app, "DataStack-Dev", {
      env: { account: "449952321849", region: "eu-central-1" },
      stackProps: { environment: "dev", branch: "feat-x" },
    });
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "sams-provider-data-dev-feat-x",
    });
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "sams-provider-migrations-dev-feat-x",
    });

    const tables = template.findResources("AWS::DynamoDB::Table");
    for (const resource of Object.values(tables)) {
      expect(resource.DeletionPolicy).toBe("Delete");
    }
  });
});
