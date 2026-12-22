import { describe, expect, it } from "bun:test";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import type { SamsMatchInput, SamsTeamInput } from "@lib/db/schemas";
import {
  enrichCompetitionMatchSides,
  fetchCompetitionScheduleForClubs,
  type CompetitionMatchRepos,
  type CompetitionMatchSams,
} from "./competition-matches";
import { aliasesForSeason } from "./seasonal-aliases";

const isoNow = "2026-08-30T12:00:00.000Z";
const seasonUuid = "season-1";
const clubUuid = "club-1";

function team(overrides: Partial<SamsTeamInput> = {}): SamsTeamInput {
  return {
    uuid: "team-1",
    type: "team",
    name: "Example Club 1",
    nameSlug: "example-club-1",
    sportsclubUuid: clubUuid,
    associationUuid: "assoc-1",
    leagueUuid: "league-1",
    leagueName: "Landesliga",
    seasonUuid,
    seasonName: "2026/27",
    seasonalAliases: [],
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams",
    ttl: unixTtlFromNow(30),
    ...overrides,
  };
}

function memoryRepos(): CompetitionMatchRepos & {
  matchesList: SamsMatchInput[];
  teamsList: SamsTeamInput[];
} {
  const matches: SamsMatchInput[] = [];
  const teams = [team()];
  return {
    matchesList: matches,
    teamsList: teams,
    matches: {
      upsert: async (input) => {
        const item: SamsMatchInput = {
          uuid: input.uuid,
          type: "match",
          ...(input.date ? { date: input.date } : {}),
          ...(input.time ? { time: input.time } : {}),
          ...(input.series ? { series: input.series } : {}),
          ...(input.leagueUuid ? { leagueUuid: input.leagueUuid } : {}),
          ...(input.competitionUuid
            ? { competitionUuid: input.competitionUuid }
            : {}),
          ...(input.competitionName
            ? { competitionName: input.competitionName }
            : {}),
          ...(input.seasonUuid ? { seasonUuid: input.seasonUuid } : {}),
          sportsclubUuids: input.sportsclubUuids,
          hasResult: input.hasResult,
          rawJson: input.rawJson,
          updatedAt: isoNow,
          lastSyncedAt: isoNow,
          source: "sams",
          ttl: input.ttl,
        };
        const index = matches.findIndex((match) => match.uuid === item.uuid);
        if (index >= 0) {
          matches[index] = item;
        } else {
          matches.push(item);
        }
        return item;
      },
    },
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

describe("competition match sync", () => {
  it("stores competition matches and aliases registered-club cup teams onto parents", async () => {
    const repos = memoryRepos();
    const cupOwn = "cup-own";
    const cupOpp = "cup-opp";
    const competitionUuid = "competition-1";

    const sams: CompetitionMatchSams = {
      getAllCompetitionMatchesWithFilter: async () => ({
        data: {
          content: [
            {
              uuid: "cup-match-1",
              date: "2026-09-01",
              time: "18:00",
              competitionUuid,
              seasonUuid,
              location: { uuid: "venue-1" },
              _embedded: {
                team1: {
                  uuid: cupOwn,
                  name: "Own Cup",
                  sportsclubUuid: clubUuid,
                },
                team2: {
                  uuid: cupOpp,
                  name: "Opp Cup",
                  sportsclubUuid: "club-2",
                },
              },
              results: null,
            },
          ],
          last: true,
        },
      }),
      getCompetitionMatchByUuid: async () => ({ data: undefined }),
      getCompetitionByUuid: async () => ({
        data: { uuid: competitionUuid, name: "Pokal" },
      }),
      getTeamByUuid: async ({ path }) => {
        if (path.uuid === cupOwn) {
          return {
            data: {
              uuid: cupOwn,
              name: "Own Cup",
              sportsclubUuid: clubUuid,
              masterTeamUuid: "team-1",
            },
          };
        }
        return {
          data: {
            uuid: cupOpp,
            name: "Opp Cup",
            sportsclubUuid: "club-2",
            masterTeamUuid: "team-2",
          },
        };
      },
    };

    const result = await fetchCompetitionScheduleForClubs({
      sams,
      repos,
      clubUuids: [clubUuid],
      seasonUuid,
      registeredClubUuids: new Set([clubUuid]),
      sleep: async () => {},
    });

    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]?.series).toBe("competition");
    expect(result.planned[0]?.competitionUuid).toBe(competitionUuid);
    expect(result.planned[0]?.competitionName).toBe("Pokal");
    expect(result.planned[0]?.sportsclubUuids.sort()).toEqual(
      [clubUuid, "club-2"].sort(),
    );

    expect(repos.matchesList).toHaveLength(1);
    expect(repos.matchesList[0]?.series).toBe("competition");
    expect(repos.matchesList[0]?.competitionName).toBe("Pokal");
    const raw = JSON.parse(repos.matchesList[0]?.rawJson ?? "{}") as {
      _embedded?: {
        team1?: { sportsclubUuid?: string };
        team2?: { sportsclubUuid?: string };
      };
    };
    expect(raw._embedded?.team1?.sportsclubUuid).toBe(clubUuid);
    expect(raw._embedded?.team2?.sportsclubUuid).toBe("club-2");

    expect(result.aliasUpdatedParentUuids).toEqual(["team-1"]);
    const parent = await repos.teams.get("team-1");
    expect(parent?.seasonalAliases).toEqual([
      { uuid: cupOwn, seasonUuid, competitionUuid },
    ]);
    expect(repos.teamsList.some((item) => item.uuid === cupOwn)).toBe(false);
    expect(repos.teamsList.some((item) => item.uuid === cupOpp)).toBe(false);
  });

  it("re-enriches sportsclubUuid from team lookup when match detail omits it", async () => {
    const sams: CompetitionMatchSams = {
      getAllCompetitionMatchesWithFilter: async () => ({
        data: { content: [], last: true },
      }),
      getCompetitionMatchByUuid: async () => ({ data: undefined }),
      getCompetitionByUuid: async () => ({ data: undefined }),
      getTeamByUuid: async ({ path }) => {
        if (path.uuid === "cup-own") {
          return {
            data: {
              uuid: "cup-own",
              name: "Own Cup",
              sportsclubUuid: clubUuid,
              masterTeamUuid: "team-1",
            },
          };
        }
        return {
          data: {
            uuid: "cup-opp",
            name: "Opp Cup",
            sportsclubUuid: "club-2",
            masterTeamUuid: "team-2",
          },
        };
      },
    };

    const sides = await enrichCompetitionMatchSides({
      sams,
      match: {
        uuid: "cup-match-1",
        _embedded: {
          team1: { uuid: "cup-own", name: "Own Cup" },
          team2: { uuid: "cup-opp", name: "Opp Cup" },
        },
      },
      teamByUuidCache: new Map(),
      sleep: async () => {},
    });

    expect(sides.sportsclubUuids.sort()).toEqual([clubUuid, "club-2"].sort());
    expect(sides._embedded.team1?.sportsclubUuid).toBe(clubUuid);
    expect(sides._embedded.team2?.sportsclubUuid).toBe("club-2");
  });

  it("preserves current-season aliases when league teams are re-synced", () => {
    expect(
      aliasesForSeason(
        [
          { uuid: "cup-old", seasonUuid: "season-0" },
          { uuid: "cup-cur", seasonUuid },
        ],
        seasonUuid,
      ),
    ).toEqual([{ uuid: "cup-cur", seasonUuid }]);
  });
});
