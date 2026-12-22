import { describe, expect, it } from "bun:test";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import type { SamsTeamInput } from "@lib/db/schemas";
import {
  aliasesForSeason,
  upsertSeasonalAliasOnParent,
  type TeamAliasRepos,
} from "./seasonal-aliases";

const isoNow = "2026-08-30T12:00:00.000Z";

function team(overrides: Partial<SamsTeamInput> = {}): SamsTeamInput {
  return {
    uuid: "team-1",
    type: "team",
    name: "Example Club 1",
    nameSlug: "example-club-1",
    sportsclubUuid: "club-1",
    associationUuid: "assoc-1",
    leagueUuid: "league-1",
    leagueName: "Landesliga",
    seasonUuid: "season-1",
    seasonName: "2026/27",
    seasonalAliases: [],
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams",
    ttl: unixTtlFromNow(30),
    ...overrides,
  };
}

function repos(
  seed: SamsTeamInput[],
): TeamAliasRepos & { teamsList: SamsTeamInput[] } {
  const teams = [...seed];
  return {
    teamsList: teams,
    teams: {
      get: async (uuid) => teams.find((item) => item.uuid === uuid) ?? null,
      upsert: async (input) => {
        const stored = team({ ...input, type: "team", source: "sams" });
        const index = teams.findIndex((item) => item.uuid === stored.uuid);
        if (index >= 0) {
          teams[index] = stored;
        } else {
          teams.push(stored);
        }
        return stored;
      },
    },
  };
}

describe("seasonal aliases", () => {
  it("records a cup team UUID on its parent league team for the season", async () => {
    const store = repos([team()]);
    const updated = await upsertSeasonalAliasOnParent({
      repos: store,
      parentTeamUuid: "team-1",
      alias: {
        uuid: "cup-team-1",
        seasonUuid: "season-1",
        competitionUuid: "competition-1",
      },
    });

    expect(updated?.seasonalAliases).toEqual([
      {
        uuid: "cup-team-1",
        seasonUuid: "season-1",
        competitionUuid: "competition-1",
      },
    ]);
  });

  it("replaces same-season aliases cleanly and drops other seasons via filter", async () => {
    const store = repos([
      team({
        seasonalAliases: [
          { uuid: "old-cup", seasonUuid: "season-0" },
          { uuid: "cup-a", seasonUuid: "season-1", competitionUuid: "comp-a" },
        ],
      }),
    ]);

    await upsertSeasonalAliasOnParent({
      repos: store,
      parentTeamUuid: "team-1",
      alias: {
        uuid: "cup-b",
        seasonUuid: "season-1",
        competitionUuid: "comp-b",
      },
    });

    const parent = await store.teams.get("team-1");
    expect(parent?.seasonalAliases).toEqual([
      { uuid: "old-cup", seasonUuid: "season-0" },
      { uuid: "cup-a", seasonUuid: "season-1", competitionUuid: "comp-a" },
      { uuid: "cup-b", seasonUuid: "season-1", competitionUuid: "comp-b" },
    ]);
    expect(aliasesForSeason(parent?.seasonalAliases, "season-1")).toEqual([
      { uuid: "cup-a", seasonUuid: "season-1", competitionUuid: "comp-a" },
      { uuid: "cup-b", seasonUuid: "season-1", competitionUuid: "comp-b" },
    ]);
  });

  it("returns null when the parent league team is missing", async () => {
    const store = repos([]);
    const updated = await upsertSeasonalAliasOnParent({
      repos: store,
      parentTeamUuid: "missing",
      alias: { uuid: "cup-team-1", seasonUuid: "season-1" },
    });
    expect(updated).toBeNull();
  });
});
