import { describe, expect, it } from "bun:test";
import {
  clubSeasonTeamsPayloadSchema,
  leagueRankingUpdatedPayloadSchema,
  matchBlockUpdatedPayloadSchema,
  clubMatchSchedulePayloadSchema,
  matchLocationSchema,
  matchProjectionSchema,
} from "./schemas";

describe("event payload schemas", () => {
  it("rejects payloads missing required projection fields", () => {
    expect(() =>
      clubSeasonTeamsPayloadSchema.parse({
        club: { uuid: "club-1" },
      }),
    ).toThrow();
  });

  it("accepts league-ranking payloads without display names", () => {
    const payload = leagueRankingUpdatedPayloadSchema.parse({
      leagueUuid: "league-1",
      seasonUuid: "season-1",
      cachedAt: "2026-08-27T12:00:00.000Z",
      refreshState: "active",
      nextRefreshAfter: null,
      isStale: false,
      entries: [{ rank: 1, teamUuid: "team-1", teamName: "Example Club 1" }],
    });

    expect(payload.leagueName).toBeUndefined();
    expect(payload.seasonName).toBeUndefined();
  });

  it("accepts league-ranking payloads with display names", () => {
    const payload = leagueRankingUpdatedPayloadSchema.parse({
      leagueUuid: "league-1",
      leagueName: "Landesliga",
      seasonUuid: "season-1",
      seasonName: "2026/27",
      cachedAt: "2026-08-27T12:00:00.000Z",
      refreshState: "active",
      nextRefreshAfter: null,
      isStale: false,
      entries: [{ rank: 1, teamUuid: "team-1", teamName: "Example Club 1" }],
    });

    expect(payload.leagueName).toBe("Landesliga");
    expect(payload.seasonName).toBe("2026/27");
  });

  it("rejects raw SAMS ranking objects in league-ranking payloads", () => {
    expect(() =>
      leagueRankingUpdatedPayloadSchema.parse({
        leagueUuid: "league-1",
        seasonUuid: "season-1",
        cachedAt: "2026-08-27T12:00:00.000Z",
        refreshState: "active",
        nextRefreshAfter: null,
        isStale: false,
        entries: [{ uuid: "team-1", teamName: "Example", rank: 1 }],
      }),
    ).toThrow();
  });

  it("rejects raw SAMS match objects in match-block payloads", () => {
    expect(() =>
      matchBlockUpdatedPayloadSchema.parse({
        matchBlockId: "block-1",
        leagueUuid: "league-1",
        date: "2026-09-01",
        refreshState: "active",
        cachedAt: "2026-08-27T12:00:00.000Z",
        nextRefreshAfter: null,
        isStale: false,
        matchUuids: ["match-1"],
        matches: [
          {
            uuid: "match-1",
            _embedded: {
              team1: {
                uuid: "team-1",
                name: "Example",
                sportsclubUuid: "club-1",
              },
            },
          },
        ],
      }),
    ).toThrow();
  });

  it("accepts match locations with optional address fields", () => {
    const location = matchLocationSchema.parse({
      uuid: "venue-1",
      name: "Sports Hall",
      street: "Musterstraße 1",
      postal: "45468",
      city: "Mülheim an der Ruhr",
      country: "DE",
    });

    expect(location).toEqual({
      uuid: "venue-1",
      name: "Sports Hall",
      street: "Musterstraße 1",
      postal: "45468",
      city: "Mülheim an der Ruhr",
      country: "DE",
    });

    const match = matchProjectionSchema.parse({
      uuid: "match-1",
      team1: { uuid: "team-1", name: "Side A" },
      team2: { uuid: "team-2", name: "Side B" },
      host: "team-host",
      location,
      hasResult: false,
    });

    expect(match.location?.postal).toBe("45468");
    expect(match.host).toBe("team-host");
  });

  it("accepts null host and omits when absent", () => {
    const withNull = matchProjectionSchema.parse({
      uuid: "match-1",
      team1: { uuid: "team-1", name: "Side A" },
      team2: { uuid: "team-2", name: "Side B" },
      host: null,
      hasResult: false,
    });
    expect(withNull.host).toBeNull();

    const without = matchProjectionSchema.parse({
      uuid: "match-2",
      team1: { uuid: "team-1", name: "Side A" },
      team2: { uuid: "team-2", name: "Side B" },
      hasResult: false,
    });
    expect(without.host).toBeUndefined();
  });

  it("accepts normalized club-match-schedule payloads", () => {
    const payload = clubMatchSchedulePayloadSchema.parse({
      club: {
        uuid: "club-1",
        name: "Example Club",
        slug: "example-club",
        logoUrl: "https://cdn.example/sams-logos/club-1.png",
      },
      season: { uuid: "season-1", name: "2026/27", current: true },
      matches: [
        {
          uuid: "match-1",
          date: "2026-09-10",
          time: "18:00",
          team1: {
            uuid: "team-1",
            name: "Example Club 1",
            sportsclubUuid: "club-1",
          },
          team2: { uuid: "team-2", name: "Opponent", sportsclubUuid: "club-2" },
          hasResult: false,
        },
      ],
      projectedAt: "2026-09-01T12:00:00.000Z",
      cachedAt: "2026-09-01T12:00:00.000Z",
      isStale: false,
    });

    expect(payload.matches).toHaveLength(1);
  });

  it("accepts competition match and match-block payloads without leagueUuid", () => {
    const match = matchProjectionSchema.parse({
      uuid: "cup-1",
      series: "competition",
      competitionUuid: "competition-1",
      competitionName: "Pokal",
      seasonUuid: "season-1",
      team1: { uuid: "cup-own", name: "Own Cup", sportsclubUuid: "club-1" },
      team2: { uuid: "cup-opp", name: "Opp Cup", sportsclubUuid: "club-2" },
      hasResult: false,
    });
    expect(match.series).toBe("competition");
    expect(match.competitionName).toBe("Pokal");

    const block = matchBlockUpdatedPayloadSchema.parse({
      matchBlockId: "competition-1|2026-09-01|venue-1|start",
      series: "competition",
      competitionUuid: "competition-1",
      competitionName: "Pokal",
      date: "2026-09-01",
      refreshState: "active",
      cachedAt: "2026-08-27T12:00:00.000Z",
      nextRefreshAfter: null,
      isStale: false,
      matchUuids: ["cup-1"],
      matches: [match],
    });
    expect(block.leagueUuid).toBeUndefined();
    expect(block.competitionUuid).toBe("competition-1");
  });

  it("accepts team projections with seasonal cup aliases", () => {
    const payload = clubSeasonTeamsPayloadSchema.parse({
      club: {
        uuid: "club-1",
        name: "Example Club",
        slug: "example-club",
        logoUrl: null,
      },
      season: { uuid: "season-1", name: "2026/27", current: true },
      teams: [
        {
          uuid: "team-1",
          name: "Example Club 1",
          slug: "example-club-1",
          leagueUuid: "league-1",
          leagueName: "Landesliga",
          aliases: [
            {
              uuid: "cup-team-1",
              seasonUuid: "season-1",
              competitionUuid: "competition-1",
            },
          ],
        },
      ],
      projectedAt: "2026-08-27T12:00:00.000Z",
    });
    expect(payload.teams[0]?.aliases).toHaveLength(1);
  });
});
