import { describe, expect, it } from "vite-plus/test";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import type { SamsTeamInput } from "@lib/db/schemas";
import { InMemoryEventPublisher } from "../events/publisher";
import { SamsEventType } from "../events/schemas";
import {
  leagueUuidsForLogoChanges,
  publishLeagueRankingsForLogoChanges,
} from "./club-logo-league-rankings";

const now = "2026-08-27T12:00:00.000Z";

function team(overrides: Partial<SamsTeamInput> & Pick<SamsTeamInput, "uuid">): SamsTeamInput {
  return {
    type: "team",
    name: "Example Team",
    nameSlug: "example-team",
    sportsclubUuid: "club-1",
    associationUuid: "assoc-1",
    leagueUuid: "league-1",
    leagueName: "Landesliga",
    seasonUuid: "season-1",
    seasonName: "2026/27",
    updatedAt: now,
    lastSyncedAt: now,
    source: "sams",
    ttl: unixTtlFromNow(30),
    ...overrides,
  };
}

describe("leagueUuidsForLogoChanges", () => {
  it("returns leagues where a registered club shares the competition", () => {
    const teams = [
      team({ uuid: "team-1", sportsclubUuid: "club-opponent", leagueUuid: "league-1" }),
      team({ uuid: "team-2", sportsclubUuid: "club-registered", leagueUuid: "league-1" }),
      team({ uuid: "team-3", sportsclubUuid: "club-other", leagueUuid: "league-2" }),
    ];
    expect(
      leagueUuidsForLogoChanges({
        teams,
        changedClubUuids: new Set(["club-opponent"]),
        registeredClubUuids: new Set(["club-registered"]),
        seasonUuid: "season-1",
      }),
    ).toEqual(["league-1"]);
  });
});

describe("publishLeagueRankingsForLogoChanges", () => {
  it("re-emits league rankings when an opponent club gains a logo", async () => {
    const publisher = new InMemoryEventPublisher();
    const published = await publishLeagueRankingsForLogoChanges({
      repos: {
        teams: {
          listAll: async () => [
            team({ uuid: "team-1", sportsclubUuid: "club-opponent" }),
            team({ uuid: "team-2", sportsclubUuid: "club-registered" }),
          ],
          upsert: async (input) => team({ ...input, uuid: input.uuid }),
        },
        clubs: {
          listAll: async () => [
            {
              sportsclubUuid: "club-opponent",
              type: "club",
              name: "Opponent",
              nameSlug: "opponent",
              logoS3Key: "sams-logos/club-opponent.jpg",
              updatedAt: now,
              lastSyncedAt: now,
              source: "sams",
              ttl: unixTtlFromNow(30),
            },
            {
              sportsclubUuid: "club-registered",
              type: "club",
              name: "Registered",
              nameSlug: "registered",
              updatedAt: now,
              lastSyncedAt: now,
              source: "sams",
              ttl: unixTtlFromNow(30),
            },
          ],
        },
        leagues: {
          listAll: async () => [
            {
              uuid: "league-1",
              type: "league",
              name: "Landesliga",
              associationUuid: "assoc-1",
              seasonUuid: "season-1",
              updatedAt: now,
              lastSyncedAt: now,
              source: "sams",
              ttl: unixTtlFromNow(30),
            },
          ],
        },
        seasons: {
          listAll: async () => [
            {
              uuid: "season-1",
              type: "season",
              name: "2026/27",
              currentSeason: true,
              updatedAt: now,
              lastSyncedAt: now,
              source: "sams",
              ttl: unixTtlFromNow(30),
            },
          ],
        },
      },
      sams: {
        getTeamByUuid: async () => ({
          data: {
            uuid: "team-1",
            sportsclubUuid: "club-opponent",
            associationUuid: "assoc-1",
          },
        }),
        getRankingsForLeague: async () => ({
          data: {
            content: [
              {
                uuid: "team-1",
                teamName: "Opponent Team",
                rank: 1,
              },
            ],
          },
        }),
      },
      publisher,
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      logoChangedClubUuids: ["club-opponent"],
      registeredClubUuids: new Set(["club-registered"]),
      sleep: async () => undefined,
    });

    expect(published).toBe(1);
    const ranking = publisher.published.find(
      (event) => event.type === SamsEventType.leagueRankingUpdated,
    );
    expect(ranking?.type).toBe(SamsEventType.leagueRankingUpdated);
    if (ranking?.type !== SamsEventType.leagueRankingUpdated) {
      throw new Error("expected league ranking event");
    }
    expect(ranking.payload.entries[0]?.logoUrl).toBe(
      "https://cdn.example/sams-logos/club-opponent.jpg",
    );
  });
});
