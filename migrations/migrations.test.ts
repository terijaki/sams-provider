import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { migrationLedgerPk, SK_MIGRATION } from "@lib/db/key-constants";
import {
  defineMigration,
  isDefinedMigration,
  type MigrationDefinition,
} from "./define-migration";
import * as discover from "./discover";
import {
  listMigrationModuleFilenames,
  loadMigrationFromFilename,
} from "./discover";
import { MIGRATION_FILENAME_PATTERN, MIGRATION_ID_PATTERN } from "./constants";
import {
  acquireMigrationLock,
  getLedgerItem,
  markMigrationDone,
  markMigrationFailed,
  migrationLedgerKey,
  recoverMigrationLock,
} from "./ledger";
import { evaluatePreDeployLedgerReadiness } from "./table-readiness";
import * as tableReadiness from "./table-readiness";
import {
  appendGithubStepSummary,
  buildMigrationSummaryMarkdown,
  formatStatsSummary,
} from "./summary";
import {
  formatBlockedRunningMessage,
  runLedgerRecovery,
  runMigrations,
  runSingleMigration,
} from "./runner";
import type { MigrationRunnerEnvironment } from "./resolve-runner-environment";

function testEnv(
  overrides: Partial<MigrationRunnerEnvironment> = {},
): MigrationRunnerEnvironment {
  return {
    environment: "dev",
    branch: "test",
    isProd: false,
    slug: "dev-test",
    samsDataTableName: "sams-provider-data-dev-test",
    ...overrides,
  };
}

function ledgerStoreKey(migrationId: string): string {
  return `${migrationLedgerPk(migrationId)}|${SK_MIGRATION}`;
}

function storeKeyFromCommandKey(
  key: Record<string, unknown> | undefined,
): string {
  return `${key?.pk as string}|${key?.sk as string}`;
}

describe("defineMigration", () => {
  it("requires reason for high-risk migrations", () => {
    expect(() =>
      defineMigration({
        id: "2026-01-01-sample",
        phase: "post-deploy",
        risk: "high",
        description: "Test",
        dryRun: async () => ({ stats: {} }),
        apply: async () => ({ stats: {} }),
      } as unknown as MigrationDefinition),
    ).toThrow(/reason is required/);
  });

  it("accepts low-risk migrations without reason", () => {
    const migration = defineMigration({
      id: "2026-01-01-expand",
      phase: "pre-deploy",
      risk: "low",
      description: "Expand",
      dryRun: async () => ({ stats: { scanned: 0 } }),
      apply: async () => ({ stats: { updated: 0 } }),
    });
    expect(isDefinedMigration(migration)).toBe(true);
  });
});

describe("migration contract (repository)", () => {
  it("has no duplicate migration ids and valid modules when present", async () => {
    const filenames = await listMigrationModuleFilenames();
    const ids = new Set<string>();

    for (const filename of filenames) {
      expect(filename).toMatch(MIGRATION_FILENAME_PATTERN);
      const idFromFilename = filename.replace(/\.ts$/, "");
      expect(idFromFilename).toMatch(MIGRATION_ID_PATTERN);
      expect(ids.has(idFromFilename)).toBe(false);
      ids.add(idFromFilename);

      const { migration } = await loadMigrationFromFilename(filename);
      expect(isDefinedMigration(migration)).toBe(true);
      expect(migration.id).toBe(idFromFilename);
      if (migration.risk === "high") {
        expect(migration.reason.trim().length).toBeGreaterThan(0);
      }
    }
  });
});

describe("ledger locking", () => {
  const tableName = "sams-provider-data-test";
  let store: Record<string, Record<string, unknown>>;

  function createMockDocClient() {
    return {
      send: mock(async (command: GetCommand | PutCommand | UpdateCommand) => {
        if (command instanceof GetCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          const item = store[key];
          return { Item: item };
        }
        if (command instanceof PutCommand) {
          const item = command.input.Item as Record<string, unknown>;
          const key = `${item.pk as string}|${item.sk as string}`;
          const existing = store[key];
          const status = existing?.status as string | undefined;
          const expression = command.input.ConditionExpression ?? "";
          if (expression.includes("attribute_not_exists(pk)")) {
            if (existing && status !== "failed") {
              throw new ConditionalCheckFailedException({
                message: "conditional",
                $metadata: {},
              });
            }
          }
          store[key] = { ...item };
          return {};
        }
        if (command instanceof UpdateCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          const existing = store[key];
          if (!existing) {
            throw new Error("missing");
          }
          const values = command.input.ExpressionAttributeValues ?? {};
          if (values[":done"]) {
            const {
              error: _removedError,
              failedAt: _removedFailedAt,
              ...rest
            } = existing;
            store[key] = {
              ...rest,
              status: "done",
              appliedAt: values[":appliedAt"],
              stats: values[":stats"],
            };
          }
          if (values[":failed"]) {
            store[key] = {
              ...existing,
              status: "failed",
              failedAt: values[":failedAt"],
              error: values[":error"],
            };
          }
          return {};
        }
        throw new Error("unexpected command");
      }),
    };
  }

  beforeEach(() => {
    store = {};
  });

  it("uses MIGRATION# pk and MIGRATION sk without GSI or ttl", async () => {
    const docClient = createMockDocClient();
    const lock = await acquireMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-a",
      phase: "post-deploy",
      risk: "low",
      startedAt: new Date().toISOString(),
    });
    expect(lock).toEqual({ outcome: "acquired" });
    const item = await getLedgerItem(
      docClient as never,
      tableName,
      "2026-01-01-a",
    );
    expect(item).toMatchObject({
      pk: "MIGRATION#2026-01-01-a",
      sk: "MIGRATION",
      migrationId: "2026-01-01-a",
      status: "running",
    });
    expect(item).not.toHaveProperty("ttl");
    expect(item).not.toHaveProperty("gsi1pk");
    expect(item).not.toHaveProperty("gsi1sk");
    expect(item).not.toHaveProperty("gsi2pk");
    expect(item).not.toHaveProperty("gsi2sk");
    expect(item).not.toHaveProperty("_et");
    expect(migrationLedgerKey("2026-01-01-a")).toEqual({
      pk: "MIGRATION#2026-01-01-a",
      sk: "MIGRATION",
    });
  });

  it("skips when migration is already done", async () => {
    store[ledgerStoreKey("2026-01-01-a")] = {
      ...migrationLedgerKey("2026-01-01-a"),
      migrationId: "2026-01-01-a",
      status: "done",
    };
    const docClient = createMockDocClient();
    const lock = await acquireMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-a",
      phase: "post-deploy",
      risk: "low",
      startedAt: new Date().toISOString(),
    });
    expect(lock).toEqual({ outcome: "already-done" });
  });

  it("blocks when migration is running", async () => {
    store[ledgerStoreKey("2026-01-01-a")] = {
      ...migrationLedgerKey("2026-01-01-a"),
      migrationId: "2026-01-01-a",
      status: "running",
    };
    const docClient = createMockDocClient();
    const lock = await acquireMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-a",
      phase: "post-deploy",
      risk: "low",
      startedAt: new Date().toISOString(),
    });
    expect(lock).toEqual({ outcome: "blocked-running" });
  });

  it("retries after failed status", async () => {
    store[ledgerStoreKey("2026-01-01-a")] = {
      ...migrationLedgerKey("2026-01-01-a"),
      migrationId: "2026-01-01-a",
      status: "failed",
    };
    const docClient = createMockDocClient();
    const lock = await acquireMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-a",
      phase: "post-deploy",
      risk: "low",
      startedAt: new Date().toISOString(),
    });
    expect(lock).toEqual({ outcome: "acquired" });
    expect(
      (await getLedgerItem(docClient as never, tableName, "2026-01-01-a"))
        ?.status,
    ).toBe("running");
  });

  it("marks done and failed", async () => {
    store[ledgerStoreKey("2026-01-01-a")] = {
      ...migrationLedgerKey("2026-01-01-a"),
      migrationId: "2026-01-01-a",
      status: "running",
    };
    const docClient = createMockDocClient();
    await markMigrationDone(docClient as never, tableName, "2026-01-01-a", {
      appliedAt: "t1",
      stats: { updated: 1 },
    });
    expect(store[ledgerStoreKey("2026-01-01-a")]?.status).toBe("done");

    store[ledgerStoreKey("2026-01-01-b")] = {
      ...migrationLedgerKey("2026-01-01-b"),
      migrationId: "2026-01-01-b",
      status: "running",
    };
    await markMigrationFailed(docClient as never, tableName, "2026-01-01-b", {
      failedAt: "t2",
      error: "boom",
    });
    expect(store[ledgerStoreKey("2026-01-01-b")]?.status).toBe("failed");
  });

  it("markMigrationDone clears a prior error field when retrying after failure", async () => {
    store[ledgerStoreKey("2026-01-01-retry")] = {
      ...migrationLedgerKey("2026-01-01-retry"),
      migrationId: "2026-01-01-retry",
      status: "running",
      error: "previous attempt",
      failedAt: "t0",
    };
    const docClient = createMockDocClient();
    await markMigrationDone(docClient as never, tableName, "2026-01-01-retry", {
      appliedAt: "t1",
      stats: { updated: 2 },
    });
    expect(store[ledgerStoreKey("2026-01-01-retry")]).toEqual({
      ...migrationLedgerKey("2026-01-01-retry"),
      migrationId: "2026-01-01-retry",
      status: "done",
      appliedAt: "t1",
      stats: { updated: 2 },
    });
  });
});

describe("pre-deploy readiness", () => {
  it("no-ops on fresh stack without SamsDataTable", () => {
    expect(
      evaluatePreDeployLedgerReadiness({
        samsDataTableExists: false,
        preDeployMigrationCount: 0,
      }).action,
    ).toBe("no-op");
  });

  it("proceeds when SamsDataTable exists", () => {
    expect(
      evaluatePreDeployLedgerReadiness({
        samsDataTableExists: true,
        preDeployMigrationCount: 1,
      }),
    ).toEqual({ action: "proceed" });
  });

  it("no-ops on ephemeral PR branch stacks when SamsDataTable is missing", () => {
    expect(
      evaluatePreDeployLedgerReadiness({
        samsDataTableExists: false,
        preDeployMigrationCount: 1,
        ephemeralPrBranchStack: true,
      }),
    ).toEqual({
      action: "no-op",
      reason:
        "Ephemeral branch stack does not have SamsDataTable yet; skipping pre-deploy until CDK creates it",
    });
  });

  it("no-ops on shared-dev/prod fresh stacks when SamsDataTable is missing", () => {
    expect(
      evaluatePreDeployLedgerReadiness({
        samsDataTableExists: false,
        preDeployMigrationCount: 1,
        ephemeralPrBranchStack: false,
      }),
    ).toEqual({
      action: "no-op",
      reason:
        "SamsDataTable does not exist yet (fresh stack bootstrap); skipping pre-deploy until CDK creates it",
    });
  });
});

describe("summary markdown", () => {
  let summaryDir: string | undefined;

  afterEach(() => {
    if (summaryDir) {
      rmSync(summaryDir, { recursive: true, force: true });
      summaryDir = undefined;
    }
  });

  it("appends consecutive GitHub step summaries without overwriting", () => {
    summaryDir = mkdtempSync(path.join(tmpdir(), "migration-gh-summary-"));
    const summaryPath = path.join(summaryDir, "step-summary.md");
    const previous = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
    try {
      appendGithubStepSummary("## pre-deploy\n\npre body\n");
      appendGithubStepSummary("## post-deploy\n\npost body\n");
      const content = readFileSync(summaryPath, "utf8");
      expect(content).toContain("## pre-deploy");
      expect(content).toContain("## post-deploy");
      expect(content.indexOf("pre-deploy")).toBeLessThan(
        content.indexOf("post-deploy"),
      );
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(process.env, "GITHUB_STEP_SUMMARY");
      } else {
        process.env.GITHUB_STEP_SUMMARY = previous;
      }
    }
  });

  it("renders a stats table", () => {
    const md = buildMigrationSummaryMarkdown({
      title: "Test",
      environmentSlug: "prod",
      phase: "post-deploy",
      rows: [
        {
          migrationId: "2026-01-01-a",
          phase: "post-deploy",
          risk: "low",
          mode: "apply",
          status: "done",
          statsSummary: formatStatsSummary({ updated: 3 }),
        },
      ],
    });
    expect(md).toContain("updated=3");
    expect(md).toContain("2026-01-01-a");
  });
});

describe("runSingleMigration", () => {
  it("creates artifactsDir before dryRun runs", async () => {
    const artifactsDir = mkdtempSync(
      path.join(tmpdir(), "migration-artifacts-"),
    );
    const dryRun = mock(async (ctx: { artifactsDir: string | undefined }) => {
      expect(ctx.artifactsDir).toBe(artifactsDir);
      expect(existsSync(artifactsDir)).toBe(true);
      return { stats: {} };
    });
    const migration = defineMigration({
      id: "2026-01-01-artifacts",
      phase: "post-deploy",
      risk: "low",
      description: "artifacts test",
      dryRun,
      apply: async () => ({ stats: {} }),
    });
    try {
      await runSingleMigration({
        migration,
        mode: "dry-run",
        env: testEnv(),
        docClient: {} as never,
        dynamoClient: {} as never,
        ledgerTableName: "sams-provider-data-dev-test",
        artifactsDir,
      });
      expect(dryRun).toHaveBeenCalled();
    } finally {
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it("refuses concurrent apply when ledger shows running", async () => {
    const migration = defineMigration({
      id: "2026-01-01-concurrent",
      phase: "post-deploy",
      risk: "low",
      description: "noop",
      dryRun: async () => ({ stats: {} }),
      apply: async () => ({ stats: { updated: 1 } }),
    });

    const store: Record<string, Record<string, unknown>> = {
      [ledgerStoreKey("2026-01-01-concurrent")]: {
        ...migrationLedgerKey("2026-01-01-concurrent"),
        migrationId: "2026-01-01-concurrent",
        status: "running",
      },
    };

    const docClient = {
      send: mock(async (command: GetCommand | PutCommand | UpdateCommand) => {
        if (command instanceof GetCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          return { Item: store[key] };
        }
        throw new Error("unexpected");
      }),
    };

    const result = await runSingleMigration({
      migration,
      mode: "apply",
      env: testEnv(),
      docClient: docClient as never,
      dynamoClient: {} as never,
      ledgerTableName: "sams-provider-data-dev-test",
    });

    expect(result.exitCode).toBe(1);
    expect(result.row.status).toBe("blocked-running");
    expect(result.row.statsSummary).toContain(
      formatBlockedRunningMessage("2026-01-01-concurrent"),
    );
    expect(result.row.statsSummary).toContain("--mode unlock");
    expect(result.row.statsSummary).toContain("--confirm");
    expect(result.row.statsSummary).toContain("--mode mark-done");
  });

  it("does not mark failed when apply succeeds but markMigrationDone fails", async () => {
    const apply = mock(async () => ({ stats: { updated: 1 } }));
    const migration = defineMigration({
      id: "2026-01-01-finalize",
      phase: "post-deploy",
      risk: "low",
      description: "finalize fail",
      dryRun: async () => ({ stats: {} }),
      apply,
    });

    const store: Record<string, Record<string, unknown>> = {};
    let failedUpdates = 0;
    let doneAttempts = 0;

    const docClient = {
      send: mock(async (command: GetCommand | PutCommand | UpdateCommand) => {
        if (command instanceof GetCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          return { Item: store[key] };
        }
        if (command instanceof PutCommand) {
          const item = command.input.Item as Record<string, unknown>;
          const key = `${item.pk as string}|${item.sk as string}`;
          store[key] = { ...item };
          return {};
        }
        if (command instanceof UpdateCommand) {
          const values = command.input.ExpressionAttributeValues ?? {};
          if (values[":done"]) {
            doneAttempts += 1;
            throw new Error("ledger write failed");
          }
          if (values[":failed"]) {
            failedUpdates += 1;
            const key = storeKeyFromCommandKey(command.input.Key);
            store[key] = {
              ...store[key],
              status: "failed",
            };
          }
          return {};
        }
        throw new Error("unexpected command");
      }),
    };

    const result = await runSingleMigration({
      migration,
      mode: "apply",
      env: testEnv(),
      docClient: docClient as never,
      dynamoClient: {} as never,
      ledgerTableName: "sams-provider-data-dev-test",
      finalizeSleep: async () => {},
      finalizeMaxAttempts: 3,
    });

    expect(apply).toHaveBeenCalled();
    expect(doneAttempts).toBe(3);
    expect(failedUpdates).toBe(0);
    expect(store[ledgerStoreKey("2026-01-01-finalize")]?.status).toBe(
      "running",
    );
    expect(result.exitCode).toBe(1);
    expect(result.row.status).toBe("finalize-failed");
  });
});

describe("runMigrations", () => {
  it("stops the phase when a migration fails without running later ones", async () => {
    const applySecond = mock(async () => ({ stats: { updated: 1 } }));
    const env = testEnv();

    const ledgerStore: Record<string, Record<string, unknown>> = {};
    const docClient = {
      send: mock(async (command: GetCommand | PutCommand | UpdateCommand) => {
        if (command instanceof GetCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          return { Item: ledgerStore[key] };
        }
        if (command instanceof PutCommand) {
          const item = command.input.Item as Record<string, unknown>;
          const key = `${item.pk as string}|${item.sk as string}`;
          ledgerStore[key] = { ...item };
          return {};
        }
        if (command instanceof UpdateCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          const existing = ledgerStore[key];
          const values = command.input.ExpressionAttributeValues ?? {};
          if (values[":failed"]) {
            ledgerStore[key] = {
              ...existing,
              status: "failed",
            };
          }
          if (values[":done"]) {
            ledgerStore[key] = {
              ...existing,
              status: "done",
              stats: values[":stats"],
            };
          }
          return {};
        }
        throw new Error("unexpected command");
      }),
    };

    const loadSpy = spyOn(discover, "loadAllMigrations").mockResolvedValue([
      {
        filename: "2026-01-01-fail.ts",
        migration: defineMigration({
          id: "2026-01-01-fail",
          phase: "post-deploy",
          risk: "low",
          description: "fail",
          dryRun: async () => ({ stats: {} }),
          apply: async () => {
            throw new Error("boom");
          },
        }),
      },
      {
        filename: "2026-01-02-next.ts",
        migration: defineMigration({
          id: "2026-01-02-next",
          phase: "post-deploy",
          risk: "low",
          description: "next",
          dryRun: async () => ({ stats: {} }),
          apply: applySecond,
        }),
      },
    ]);
    const tableSpy = spyOn(
      tableReadiness,
      "dynamoTableExists",
    ).mockResolvedValue(true);

    const artifactsDir = mkdtempSync(
      path.join(tmpdir(), "migration-run-artifacts-"),
    );
    try {
      const result = await runMigrations({
        phase: "post-deploy",
        mode: "apply",
        autoApplyOnlyLowRisk: true,
        env,
        dynamoClient: {} as never,
        docClient: docClient as never,
        artifactsDir,
      });

      expect(applySecond).not.toHaveBeenCalled();
      expect(result.exitCode).toBe(1);
      expect(result.markdown).toContain("Stopped post-deploy phase");
      expect(result.rows).toHaveLength(1);
    } finally {
      loadSpy.mockRestore();
      tableSpy.mockRestore();
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it("skips cleanly on ephemeral pre-deploy when SamsDataTable is missing", async () => {
    const loadSpy = spyOn(discover, "loadAllMigrations").mockResolvedValue([
      {
        filename: "2026-01-01-expand.ts",
        migration: defineMigration({
          id: "2026-01-01-expand",
          phase: "pre-deploy",
          risk: "low",
          description: "expand",
          dryRun: async () => ({ stats: {} }),
          apply: async () => ({ stats: {} }),
        }),
      },
    ]);
    const tableSpy = spyOn(
      tableReadiness,
      "dynamoTableExists",
    ).mockResolvedValue(false);
    const ephemeralSpy = spyOn(
      tableReadiness,
      "isEphemeralPrBranchStack",
    ).mockReturnValue(true);

    try {
      const result = await runMigrations({
        phase: "pre-deploy",
        mode: "apply",
        autoApplyOnlyLowRisk: true,
        env: testEnv({ branch: "feat-x" }),
        dynamoClient: {} as never,
        docClient: {} as never,
        artifactsDir: undefined,
      });
      expect(result.exitCode).toBe(0);
      expect(result.markdown).toContain("Ephemeral branch stack");
      expect(result.markdown).toContain("SamsDataTable");
    } finally {
      loadSpy.mockRestore();
      tableSpy.mockRestore();
      ephemeralSpy.mockRestore();
    }
  });
});

describe("operator lock recovery", () => {
  const tableName = "sams-provider-data-test";

  function createRecoveryDocClient(
    store: Record<string, Record<string, unknown>>,
  ) {
    return {
      send: mock(async (command: GetCommand | PutCommand | UpdateCommand) => {
        if (command instanceof GetCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          return { Item: store[key] };
        }
        if (command instanceof UpdateCommand) {
          const key = storeKeyFromCommandKey(command.input.Key);
          const existing = store[key];
          const values = command.input.ExpressionAttributeValues ?? {};
          if (!existing || existing.status !== "running") {
            throw new ConditionalCheckFailedException({
              message: "conditional",
              $metadata: {},
            });
          }
          if (values[":done"]) {
            store[key] = {
              ...existing,
              status: "done",
              appliedAt: values[":appliedAt"],
              recoveredAt: values[":recoveredAt"],
              recoveredBy: values[":recoveredBy"],
              recoveryMode: values[":recoveryMode"],
            };
            return {};
          }
          if (values[":failed"]) {
            store[key] = {
              ...existing,
              status: "failed",
              failedAt: values[":failedAt"],
              error: values[":error"],
              recoveredAt: values[":recoveredAt"],
              recoveredBy: values[":recoveredBy"],
              recoveryMode: values[":recoveryMode"],
            };
            return {};
          }
        }
        throw new Error("unexpected command");
      }),
    };
  }

  it("unlocks a running row and rejects a done row", async () => {
    const store: Record<string, Record<string, unknown>> = {
      [ledgerStoreKey("2026-01-01-stuck")]: {
        ...migrationLedgerKey("2026-01-01-stuck"),
        migrationId: "2026-01-01-stuck",
        status: "running",
      },
      [ledgerStoreKey("2026-01-01-done")]: {
        ...migrationLedgerKey("2026-01-01-done"),
        migrationId: "2026-01-01-done",
        status: "done",
      },
    };
    const docClient = createRecoveryDocClient(store);

    const unlocked = await recoverMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-stuck",
      mode: "unlock",
      recoveredAt: "t-recover",
      recoveredBy: "operator",
    });
    expect(unlocked).toEqual({
      outcome: "recovered",
      previousStatus: "running",
      nextStatus: "failed",
    });
    expect(store[ledgerStoreKey("2026-01-01-stuck")]?.status).toBe("failed");
    expect(store[ledgerStoreKey("2026-01-01-stuck")]?.recoveryMode).toBe(
      "unlock",
    );

    const rejected = await recoverMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-done",
      mode: "unlock",
      recoveredAt: "t-recover",
      recoveredBy: "operator",
    });
    expect(rejected.outcome).toBe("rejected");
    expect(store[ledgerStoreKey("2026-01-01-done")]?.status).toBe("done");
  });

  it("marks a running row done and rejects mark-done on a done row", async () => {
    const store: Record<string, Record<string, unknown>> = {
      [ledgerStoreKey("2026-01-01-applied")]: {
        ...migrationLedgerKey("2026-01-01-applied"),
        migrationId: "2026-01-01-applied",
        status: "running",
      },
      [ledgerStoreKey("2026-01-01-done")]: {
        ...migrationLedgerKey("2026-01-01-done"),
        migrationId: "2026-01-01-done",
        status: "done",
      },
    };
    const docClient = createRecoveryDocClient(store);

    const marked = await recoverMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-applied",
      mode: "mark-done",
      recoveredAt: "t-done",
      recoveredBy: "operator",
    });
    expect(marked).toEqual({
      outcome: "recovered",
      previousStatus: "running",
      nextStatus: "done",
    });
    expect(store[ledgerStoreKey("2026-01-01-applied")]?.status).toBe("done");

    const rejected = await recoverMigrationLock(docClient as never, tableName, {
      migrationId: "2026-01-01-done",
      mode: "mark-done",
      recoveredAt: "t-done",
      recoveredBy: "operator",
    });
    expect(rejected.outcome).toBe("rejected");
    expect(store[ledgerStoreKey("2026-01-01-done")]?.status).toBe("done");
  });

  it("writes recovery summary for unlock via runLedgerRecovery", async () => {
    const store: Record<string, Record<string, unknown>> = {
      [ledgerStoreKey("2026-01-01-stuck")]: {
        ...migrationLedgerKey("2026-01-01-stuck"),
        migrationId: "2026-01-01-stuck",
        status: "running",
      },
    };
    const docClient = createRecoveryDocClient(store);
    const tableSpy = spyOn(
      tableReadiness,
      "dynamoTableExists",
    ).mockResolvedValue(true);
    try {
      const result = await runLedgerRecovery({
        migrationId: "2026-01-01-stuck",
        mode: "unlock",
        env: testEnv(),
        docClient: docClient as never,
        dynamoClient: {} as never,
        artifactsDir: undefined,
        recoveredBy: "operator",
      });
      expect(result.exitCode).toBe(0);
      expect(result.markdown).toContain("running → failed");
      expect(store[ledgerStoreKey("2026-01-01-stuck")]?.status).toBe("failed");
    } finally {
      tableSpy.mockRestore();
    }
  });
});
