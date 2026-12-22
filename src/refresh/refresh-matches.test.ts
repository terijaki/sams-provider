import { describe, expect, it } from "bun:test";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import type {
  SamsClubInput,
  SamsLeagueInput,
  SamsMatchInput,
  SamsSeasonInput,
  SamsSyncMetaInput,
  SamsTeamInput,
} from "@lib/db/schemas";
import { DEFAULT_MATCH_REFRESH_POLICY } from "../config/schema";
import { eventBridgeDetail } from "../events/eventbridge-detail";
import { InMemoryEventPublisher } from "../events/publisher";
import { SamsEventType } from "../events/schemas";
import { SNAPSHOT_REFRESH_STATE } from "./mode";
import {
  refreshMatchesAndRankings,
  type MatchRefreshRepos,
  type MatchRefreshSams,
} from "./refresh-matches";

const now = new Date("2026-08-30T12:00:00.000Z");
const isoNow = now.toISOString();
const clubUuid = "club-1";
const leagueUuid = "league-1";
const seasonUuid = "season-1";

const rawMatch = {
  uuid: "match-1",
  date: "2026-10-04",
  time: "16:00",
  leagueUuid,
  seasonUuid,
  location: { uuid: "venue-1" },
  _embedded: {
    team1: { uuid: "team-1", name: "Example Club 1", sportsclubUuid: clubUuid },
    team2: { uuid: "team-2", name: "Opponent", sportsclubUuid: "club-2" },
  },
  results: null,
};

const otherTeamMatch = {
  uuid: "match-other",
  date: "2026-08-30",
  time: "10:00",
  leagueUuid,
  seasonUuid,
  location: { uuid: "venue-2" },
  _embedded: {
    team1: { uuid: "team-3", name: "Other A", sportsclubUuid: "club-3" },
    team2: { uuid: "team-4", name: "Other B", sportsclubUuid: "club-4" },
  },
  results: null,
};

function clubRow(overrides: Partial<SamsClubInput> = {}): SamsClubInput {
  return {
    sportsclubUuid: clubUuid,
    type: "club",
    name: "Example Club",
    nameSlug: "example-club",
    associationUuid: "assoc-1",
    associationName: "Assoc",
    logoS3Key: "sams-logos/club-1.png",
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams",
    ttl: unixTtlFromNow(30),
    ...overrides,
  };
}

function teamRow(
  uuid: string,
  name: string,
  overrides: Partial<SamsTeamInput> = {},
): SamsTeamInput {
  return {
    uuid,
    type: "team",
    name,
    nameSlug: name.toLowerCase().replaceAll(" ", "-"),
    sportsclubUuid: uuid === "team-1" ? clubUuid : "club-2",
    associationUuid: "assoc-1",
    leagueUuid,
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

function seasonRow(): SamsSeasonInput {
  return {
    uuid: seasonUuid,
    type: "season",
    name: "2026/27",
    currentSeason: true,
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams",
    ttl: unixTtlFromNow(30),
  };
}

function leagueRow(): SamsLeagueInput {
  return {
    uuid: leagueUuid,
    type: "league",
    name: "Landesliga",
    associationUuid: "assoc-1",
    seasonUuid,
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams",
    ttl: unixTtlFromNow(30),
  };
}

function storedMatch(overrides: Partial<SamsMatchInput> = {}): SamsMatchInput {
  return {
    uuid: "match-1",
    type: "match",
    date: "2026-10-04",
    time: "16:00",
    leagueUuid,
    seasonUuid,
    locationUuid: "venue-1",
    sportsclubUuids: [clubUuid, "club-2"],
    hasResult: false,
    rawJson: JSON.stringify(rawMatch),
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams",
    ttl: unixTtlFromNow(30),
    ...overrides,
  };
}

function memoryRepos(
  seedMatches: SamsMatchInput[] = [],
  options: { clubs?: SamsClubInput[] } = {},
): MatchRefreshRepos {
  const matches = [...seedMatches];
  const teams = [
    teamRow("team-1", "Example Club 1"),
    teamRow("team-2", "Opponent"),
  ];
  const syncMetaByJob = new Map<string, SamsSyncMetaInput>();
  // Fresh competition schedule meta so adaptive runs without due matches skip SAMS.
  syncMetaByJob.set("competition-schedule", {
    job: "competition-schedule",
    type: "sync-meta",
    status: "success",
    durationMs: 0,
    itemCount: 0,
    updatedAt: isoNow,
    lastSyncedAt: isoNow,
    source: "sams-provider",
    ttl: unixTtlFromNow(365),
  });
  const clubs = options.clubs ?? [clubRow()];
  return {
    matches: {
      listAll: async () => matches,
      upsert: async (input) => {
        const item = storedMatch({
          uuid: input.uuid,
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
          ttl: input.ttl,
        });
        const index = matches.findIndex((match) => match.uuid === item.uuid);
        if (index >= 0) {
          matches[index] = item;
        } else {
          matches.push(item);
        }
        return item;
      },
    },
    clubs: { listAll: async () => clubs },
    teams: {
      listAll: async () => teams,
      listBySportsclub: async (sportsclubUuid) =>
        teams.filter((team) => team.sportsclubUuid === sportsclubUuid),
      get: async (uuid) => teams.find((team) => team.uuid === uuid) ?? null,
      upsert: async (input) => {
        const stored = teamRow(input.uuid, input.name, {
          sportsclubUuid: input.sportsclubUuid,
          seasonalAliases: input.seasonalAliases ?? [],
          ...(input.leagueUuid ? { leagueUuid: input.leagueUuid } : {}),
          ...(input.leagueName ? { leagueName: input.leagueName } : {}),
        });
        const index = teams.findIndex((team) => team.uuid === stored.uuid);
        if (index >= 0) {
          teams[index] = stored;
        } else {
          teams.push(stored);
        }
        return stored;
      },
    },
    leagues: { listAll: async () => [leagueRow()] },
    seasons: { listAll: async () => [seasonRow()] },
    syncMeta: {
      get: async (job) => syncMetaByJob.get(job) ?? null,
      put: async (input) => {
        const item: SamsSyncMetaInput = {
          job: input.job,
          type: "sync-meta",
          status: input.status,
          ...(input.itemCount !== undefined
            ? { itemCount: input.itemCount }
            : {}),
          durationMs: input.durationMs,
          ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
          updatedAt: isoNow,
          lastSyncedAt: isoNow,
          source: "sams-provider",
          ttl: unixTtlFromNow(365),
        };
        syncMetaByJob.set(input.job, item);
        return item;
      },
    },
  };
}

function samsClient(args: {
  listCalls?: string[];
  rankingCalls?: string[];
  detailCalls?: string[];
  competitionListCalls?: string[];
  competitionDetailCalls?: string[];
  listContent?: Array<typeof rawMatch | typeof otherTeamMatch>;
  competitionListContent?: Array<Record<string, unknown>>;
  teamByUuid?: Record<
    string,
    {
      uuid: string;
      name: string;
      sportsclubUuid: string;
      associationUuid?: string;
      masterTeamUuid?: string;
    }
  >;
}): MatchRefreshSams {
  const listCalls = args.listCalls ?? [];
  const rankingCalls = args.rankingCalls ?? [];
  const detailCalls = args.detailCalls ?? [];
  const competitionListCalls = args.competitionListCalls ?? [];
  const competitionDetailCalls = args.competitionDetailCalls ?? [];
  const listContent = args.listContent ?? [rawMatch];
  const competitionListContent = args.competitionListContent ?? [];
  const teamByUuid = args.teamByUuid ?? {};
  return {
    getAllSeasons: async () => ({
      data: [{ uuid: seasonUuid, name: "2026/27", currentSeason: true }],
    }),
    getAllLeagueMatches: async ({ query }) => {
      listCalls.push(
        query["for-league"] ? `league:${query["for-league"]}` : "club",
      );
      return { data: { content: listContent, last: true } };
    },
    getLeagueMatchByUuid: async ({ path }) => {
      detailCalls.push(path.uuid);
      if (path.uuid === otherTeamMatch.uuid) {
        return { data: otherTeamMatch };
      }
      return { data: rawMatch };
    },
    getAllCompetitionMatchesWithFilter: async ({ query }) => {
      competitionListCalls.push(
        query["for-sportsclub"]
          ? `club:${query["for-sportsclub"]}`
          : "competition",
      );
      return { data: { content: competitionListContent, last: true } };
    },
    getCompetitionMatchByUuid: async ({ path }) => {
      competitionDetailCalls.push(path.uuid);
      const listed = competitionListContent.find(
        (match) => match.uuid === path.uuid,
      );
      return { data: (listed as typeof rawMatch | undefined) ?? undefined };
    },
    getCompetitionByUuid: async ({ path }) => ({
      data: { uuid: path.uuid, name: "Pokal" },
    }),
    getRankingsForLeague: async ({ path }) => {
      rankingCalls.push(path.uuid);
      return {
        data: {
          content: [
            { uuid: "team-1", teamName: "Example Club 1", rank: 1, points: 6 },
          ],
        },
      };
    },
    getTeamByUuid: async ({ path }) => {
      const known = teamByUuid[path.uuid];
      if (known) {
        return { data: known };
      }
      return {
        data: {
          uuid: path.uuid,
          name: "Example Club 1",
          sportsclubUuid: clubUuid,
          associationUuid: "assoc-1",
        },
      };
    },
  };
}

describe("refreshMatchesAndRankings", () => {
  const clubs = [
    { uuid: clubUuid, name: "Example Club", consumerIds: ["consumer-1"] },
  ];

  it("does not fetch SAMS when adaptive refresh has stored matches that are not due", async () => {
    const listCalls: string[] = [];
    const rankingCalls: string[] = [];
    const publisher = new InMemoryEventPublisher();
    const result = await refreshMatchesAndRankings({
      sams: samsClient({ listCalls, rankingCalls }),
      repos: memoryRepos([storedMatch()]),
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      now,
      sleep: async () => {},
    });

    expect(result).toEqual({ dueBlocks: 0, published: 0, mode: "adaptive" });
    expect(listCalls).toEqual([]);
    expect(rankingCalls).toEqual([]);
    expect(publisher.published).toEqual([]);
  });

  it("publishes schedule and rankings in snapshot mode even when no match is due", async () => {
    const listCalls: string[] = [];
    const rankingCalls: string[] = [];
    const publisher = new InMemoryEventPublisher();
    const result = await refreshMatchesAndRankings({
      sams: samsClient({ listCalls, rankingCalls }),
      repos: memoryRepos([storedMatch()]),
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      mode: "snapshot",
      now,
      sleep: async () => {},
    });

    expect(result.mode).toBe("snapshot");
    expect(result.dueBlocks).toBe(0);
    expect(listCalls).toEqual(["club", `league:${leagueUuid}`]);
    expect(rankingCalls).toEqual([leagueUuid]);
    expect(publisher.published.map((event) => event.type)).toEqual([
      SamsEventType.leagueRankingUpdated,
      SamsEventType.clubMatchScheduleUpdated,
    ]);

    const ranking = publisher.published.find(
      (event) => event.type === SamsEventType.leagueRankingUpdated,
    );
    if (!ranking || ranking.type !== SamsEventType.leagueRankingUpdated) {
      throw new Error("expected ranking event");
    }
    expect(ranking.payload.refreshState).toBe(SNAPSHOT_REFRESH_STATE);
    expect(ranking.payload.leagueUuid).toBe(leagueUuid);
    expect(ranking.payload.entries).toHaveLength(1);

    const schedule = publisher.published.find(
      (event) => event.type === SamsEventType.clubMatchScheduleUpdated,
    );
    if (!schedule || schedule.type !== SamsEventType.clubMatchScheduleUpdated) {
      throw new Error("expected schedule event");
    }
    expect(schedule.payload.club.uuid).toBe(clubUuid);
    expect(schedule.payload.matches).toHaveLength(1);
  });

  it("includes full-season fixtures in snapshot schedule events", async () => {
    const earlySeasonMatch = storedMatch({
      uuid: "match-early",
      date: "2026-07-01",
      time: "18:00",
      rawJson: JSON.stringify({
        ...rawMatch,
        uuid: "match-early",
        date: "2026-07-01",
        time: "18:00",
      }),
    });
    const publisher = new InMemoryEventPublisher();
    await refreshMatchesAndRankings({
      sams: samsClient({ listContent: [rawMatch, otherTeamMatch] }),
      repos: memoryRepos([earlySeasonMatch, storedMatch()]),
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      mode: "snapshot",
      now,
      sleep: async () => {},
    });

    const schedule = publisher.published.find(
      (event) => event.type === SamsEventType.clubMatchScheduleUpdated,
    );
    if (!schedule || schedule.type !== SamsEventType.clubMatchScheduleUpdated) {
      throw new Error("expected schedule event");
    }
    expect(schedule.payload.matches.map((match) => match.uuid).sort()).toEqual([
      "match-1",
      "match-early",
    ]);
  });

  it("returns zeros when no clubs are registered", async () => {
    const publisher = new InMemoryEventPublisher();
    const result = await refreshMatchesAndRankings({
      sams: samsClient({}),
      repos: memoryRepos(),
      publisher,
      clubs: [],
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      mode: "snapshot",
      now,
      sleep: async () => {},
    });
    expect(result).toEqual({ dueBlocks: 0, published: 0, mode: "snapshot" });
    expect(publisher.published).toEqual([]);
  });

  it("polls rankings for other-team blocks after the registered club match settled", async () => {
    const listCalls: string[] = [];
    const rankingCalls: string[] = [];
    const detailCalls: string[] = [];
    const publisher = new InMemoryEventPublisher();
    const result = await refreshMatchesAndRankings({
      sams: samsClient({ listCalls, rankingCalls, detailCalls }),
      repos: memoryRepos([
        storedMatch({
          uuid: "match-1",
          date: "2026-08-29",
          time: "10:00",
          hasResult: true,
          sportsclubUuids: [clubUuid, "club-2"],
          rawJson: JSON.stringify({
            ...rawMatch,
            date: "2026-08-29",
            time: "10:00",
            results: { winner: "team1" },
          }),
        }),
        storedMatch({
          uuid: otherTeamMatch.uuid,
          date: otherTeamMatch.date,
          time: otherTeamMatch.time,
          locationUuid: "venue-2",
          sportsclubUuids: ["club-3", "club-4"],
          hasResult: false,
          rawJson: JSON.stringify(otherTeamMatch),
        }),
      ]),
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      now,
      sleep: async () => {},
    });

    expect(result.mode).toBe("adaptive");
    expect(result.published).toBe(1);
    expect(listCalls).toEqual([]);
    expect(detailCalls).toEqual([]);
    expect(rankingCalls).toEqual([leagueUuid]);
    expect(publisher.published.map((event) => event.type)).toEqual([
      SamsEventType.leagueRankingUpdated,
    ]);

    const ranking = publisher.published[0];
    if (!ranking || ranking.type !== SamsEventType.leagueRankingUpdated) {
      throw new Error("expected ranking event");
    }
    expect(ranking.payload.leagueUuid).toBe(leagueUuid);
    expect(ranking.payload.sourceMatchBlockId).toEqual(
      expect.stringContaining(`${leagueUuid}|${otherTeamMatch.date}|venue-2|`),
    );

    const detail = JSON.parse(eventBridgeDetail(ranking, [clubUuid])) as {
      clubUuids?: string[];
    };
    expect(detail.clubUuids).toContain(clubUuid);
  });

  it("does not publish match blocks for other-team-only due blocks", async () => {
    const detailCalls: string[] = [];
    const publisher = new InMemoryEventPublisher();
    await refreshMatchesAndRankings({
      sams: samsClient({ detailCalls }),
      repos: memoryRepos([
        storedMatch({
          uuid: otherTeamMatch.uuid,
          date: otherTeamMatch.date,
          time: otherTeamMatch.time,
          locationUuid: "venue-2",
          sportsclubUuids: ["club-3", "club-4"],
          hasResult: false,
          rawJson: JSON.stringify(otherTeamMatch),
        }),
      ]),
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      now,
      sleep: async () => {},
    });

    expect(detailCalls).toEqual([]);
    expect(
      publisher.published.some(
        (event) => event.type === SamsEventType.matchBlockUpdated,
      ),
    ).toBe(false);
    expect(
      publisher.published.some(
        (event) => event.type === SamsEventType.leagueRankingUpdated,
      ),
    ).toBe(true);
  });

  it("syncs competition matches, records seasonal aliases, and emits logos for both sides", async () => {
    const cupTeamUuid = "cup-team-own";
    const opponentCupTeamUuid = "cup-team-opp";
    const competitionUuid = "competition-1";
    const rawCupMatch = {
      uuid: "cup-match-1",
      date: "2026-08-30",
      time: "16:00",
      competitionUuid,
      seasonUuid,
      location: { uuid: "venue-cup" },
      _embedded: {
        team1: {
          uuid: cupTeamUuid,
          name: "Example Club Pokal",
          sportsclubUuid: clubUuid,
        },
        team2: {
          uuid: opponentCupTeamUuid,
          name: "Opponent Pokal",
          sportsclubUuid: "club-2",
        },
      },
      results: null,
    };
    const competitionListCalls: string[] = [];
    const competitionDetailCalls: string[] = [];
    const publisher = new InMemoryEventPublisher();
    // Empty matches trigger bootstrap which always fetches competition schedules.
    const repos = memoryRepos([], {
      clubs: [
        clubRow(),
        clubRow({
          sportsclubUuid: "club-2",
          name: "Opponent Club",
          nameSlug: "opponent-club",
          logoS3Key: "sams-logos/club-2.webp",
        }),
      ],
    });

    const result = await refreshMatchesAndRankings({
      sams: samsClient({
        listContent: [],
        competitionListCalls,
        competitionDetailCalls,
        competitionListContent: [rawCupMatch],
        teamByUuid: {
          [cupTeamUuid]: {
            uuid: cupTeamUuid,
            name: "Example Club Pokal",
            sportsclubUuid: clubUuid,
            associationUuid: "assoc-1",
            masterTeamUuid: "team-1",
          },
          [opponentCupTeamUuid]: {
            uuid: opponentCupTeamUuid,
            name: "Opponent Pokal",
            sportsclubUuid: "club-2",
            associationUuid: "assoc-1",
            masterTeamUuid: "team-2",
          },
        },
      }),
      repos,
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-cup",
      now,
      sleep: async () => {},
    });

    expect(competitionListCalls).toEqual([`club:${clubUuid}`]);
    expect(result.published).toBeGreaterThan(0);

    const parent = await repos.teams.get("team-1");
    expect(parent?.seasonalAliases).toEqual([
      {
        uuid: cupTeamUuid,
        seasonUuid,
        competitionUuid,
      },
    ]);
    // Opponent cup teams must not become standalone teams.
    expect(await repos.teams.get(cupTeamUuid)).toBeNull();
    expect(await repos.teams.get(opponentCupTeamUuid)).toBeNull();

    const schedule = publisher.published.find(
      (event) => event.type === SamsEventType.clubMatchScheduleUpdated,
    );
    if (!schedule || schedule.type !== SamsEventType.clubMatchScheduleUpdated) {
      throw new Error("expected schedule event");
    }
    const cupProjection = schedule.payload.matches.find(
      (match) => match.uuid === "cup-match-1",
    );
    expect(cupProjection?.series).toBe("competition");
    expect(cupProjection?.competitionUuid).toBe(competitionUuid);
    expect(cupProjection?.competitionName).toBe("Pokal");
    expect(cupProjection?.team1.uuid).toBe(cupTeamUuid);
    expect(cupProjection?.team2.uuid).toBe(opponentCupTeamUuid);
    expect(cupProjection?.team1.sportsclubUuid).toBe(clubUuid);
    expect(cupProjection?.team2.sportsclubUuid).toBe("club-2");
    expect(cupProjection?.team1.logoUrl).toBe(
      "https://cdn.example/sams-logos/club-1.png",
    );
    expect(cupProjection?.team2.logoUrl).toBe(
      "https://cdn.example/sams-logos/club-2.webp",
    );

    const teamsEvent = publisher.published.find(
      (event) => event.type === SamsEventType.clubSeasonTeamsUpdated,
    );
    if (
      !teamsEvent ||
      teamsEvent.type !== SamsEventType.clubSeasonTeamsUpdated
    ) {
      throw new Error("expected club-season-teams event with aliases");
    }
    const aliased = teamsEvent.payload.teams.find(
      (team) => team.uuid === "team-1",
    );
    expect(aliased?.aliases).toEqual([
      { uuid: cupTeamUuid, seasonUuid, competitionUuid },
    ]);
  });

  it("refreshes due competition match blocks without ranking polls", async () => {
    const competitionUuid = "competition-1";
    const rawCupMatch = {
      uuid: "cup-match-due",
      date: "2026-08-30",
      time: "10:00",
      competitionUuid,
      seasonUuid,
      location: { uuid: "venue-cup" },
      _embedded: {
        team1: {
          uuid: "cup-own",
          name: "Example Cup",
          sportsclubUuid: clubUuid,
        },
        team2: { uuid: "cup-opp", name: "Opp Cup", sportsclubUuid: "club-2" },
      },
      results: null,
    };
    const competitionDetailCalls: string[] = [];
    const rankingCalls: string[] = [];
    const publisher = new InMemoryEventPublisher();
    const repos = memoryRepos(
      [
        storedMatch({
          uuid: "cup-match-due",
          date: "2026-08-30",
          time: "10:00",
          series: "competition",
          competitionUuid,
          competitionName: "Pokal",
          leagueUuid: undefined,
          locationUuid: "venue-cup",
          sportsclubUuids: [clubUuid, "club-2"],
          hasResult: false,
          rawJson: JSON.stringify({
            ...rawCupMatch,
            series: "competition",
            competitionName: "Pokal",
          }),
        }),
      ],
      {
        clubs: [
          clubRow(),
          clubRow({
            sportsclubUuid: "club-2",
            name: "Opponent Club",
            nameSlug: "opponent-club",
            logoS3Key: "sams-logos/club-2.webp",
          }),
        ],
      },
    );

    await refreshMatchesAndRankings({
      sams: samsClient({
        rankingCalls,
        competitionDetailCalls,
        // Detail payloads can omit sportsclubUuid; refresh must re-enrich via /teams/{uuid}.
        competitionListContent: [
          {
            ...rawCupMatch,
            _embedded: {
              team1: { uuid: "cup-own", name: "Example Cup" },
              team2: { uuid: "cup-opp", name: "Opp Cup" },
            },
          },
        ],
        teamByUuid: {
          "cup-own": {
            uuid: "cup-own",
            name: "Example Cup",
            sportsclubUuid: clubUuid,
            associationUuid: "assoc-1",
            masterTeamUuid: "team-1",
          },
          "cup-opp": {
            uuid: "cup-opp",
            name: "Opp Cup",
            sportsclubUuid: "club-2",
            associationUuid: "assoc-1",
            masterTeamUuid: "team-2",
          },
        },
      }),
      repos,
      publisher,
      clubs,
      policy: DEFAULT_MATCH_REFRESH_POLICY,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-cup-due",
      now,
      sleep: async () => {},
    });

    expect(competitionDetailCalls).toEqual(["cup-match-due"]);
    expect(rankingCalls).toEqual([]);
    const blockEvent = publisher.published.find(
      (event) => event.type === SamsEventType.matchBlockUpdated,
    );
    if (!blockEvent || blockEvent.type !== SamsEventType.matchBlockUpdated) {
      throw new Error("expected match-block event");
    }
    expect(blockEvent.payload.series).toBe("competition");
    expect(blockEvent.payload.competitionUuid).toBe(competitionUuid);
    expect(blockEvent.payload.competitionName).toBe("Pokal");
    expect(blockEvent.payload.leagueUuid).toBeUndefined();
    expect(blockEvent.payload.matches[0]?.series).toBe("competition");
    expect(blockEvent.payload.matches[0]?.team1.sportsclubUuid).toBe(clubUuid);
    expect(blockEvent.payload.matches[0]?.team2.sportsclubUuid).toBe("club-2");
    expect(blockEvent.payload.matches[0]?.team1.logoUrl).toBe(
      "https://cdn.example/sams-logos/club-1.png",
    );
    expect(blockEvent.payload.matches[0]?.team2.logoUrl).toBe(
      "https://cdn.example/sams-logos/club-2.webp",
    );

    const stored = (await repos.matches.listAll()).find(
      (match) => match.uuid === "cup-match-due",
    );
    expect(stored?.sportsclubUuids.sort()).toEqual([clubUuid, "club-2"].sort());
  });
});
