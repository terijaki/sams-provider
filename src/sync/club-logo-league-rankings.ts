import type { SamsSeasonInput, SamsTeamInput } from "@lib/db/schemas";
import type { PublishBatchItem } from "../events/publisher";
import { createEventEnvelope, SamsEventType } from "../events/schemas";
import {
  buildLeagueRankingProjection,
  type LeagueRankingRepos,
  type LeagueRankingSams,
  type SamsLeagueRankingEntry,
} from "../projections/league-ranking";
import { SNAPSHOT_REFRESH_STATE } from "../refresh/mode";

export type ClubLogoLeagueRankingSams = LeagueRankingSams & {
  getRankingsForLeague(args: {
    path: { uuid: string };
    query: { page: number; size: number };
  }): Promise<{
    data?: { content?: SamsLeagueRankingEntry[] };
    error?: unknown;
  }>;
};

export type ClubLogoLeagueRankingWarn = (
  message: string,
  context: { leagueUuid: string },
) => void;

export async function buildLeagueRankingPublishItemsForLogoChanges(args: {
  repos: Pick<LeagueRankingRepos, "teams" | "clubs" | "leagues" | "seasons">;
  sams: ClubLogoLeagueRankingSams;
  publicLogoBaseUrl: string;
  sourceSyncId: string;
  logoChangedClubUuids: readonly string[];
  registeredClubUuids: ReadonlySet<string>;
  sleep?: (ms: number) => Promise<void>;
  warn?: ClubLogoLeagueRankingWarn;
}): Promise<PublishBatchItem[]> {
  if (
    args.logoChangedClubUuids.length === 0 ||
    args.registeredClubUuids.size === 0
  ) {
    return [];
  }

  const sleep = args.sleep ?? defaultSleep;
  const changedClubUuids = new Set(args.logoChangedClubUuids);
  const teams = await args.repos.teams.listAll();
  const currentSeason = await resolveCurrentSeason(args.repos.seasons);
  if (!currentSeason) {
    return [];
  }

  const leagueUuids = leagueUuidsForLogoChanges({
    teams,
    changedClubUuids,
    registeredClubUuids: args.registeredClubUuids,
    seasonUuid: currentSeason.uuid,
  });
  if (leagueUuids.length === 0) {
    return [];
  }

  const cachedAt = new Date().toISOString();
  const events: PublishBatchItem[] = [];
  for (const leagueUuid of leagueUuids) {
    try {
      const { data: rankingData, error } = await args.sams.getRankingsForLeague(
        {
          path: { uuid: leagueUuid },
          query: { page: 0, size: 100 },
        },
      );
      if (error) {
        args.warn?.(
          "Skipping league ranking re-emit after logo change: SAMS rankings error",
          {
            leagueUuid,
          },
        );
        continue;
      }
      const content = rankingData?.content;
      if (!content?.length) {
        args.warn?.(
          "Skipping league ranking re-emit after logo change: no ranking content",
          {
            leagueUuid,
          },
        );
        continue;
      }

      const ranking = await buildLeagueRankingProjection({
        entries: content,
        repos: args.repos,
        sams: args.sams,
        publicLogoBaseUrl: args.publicLogoBaseUrl,
        leagueUuid,
        seasonUuid: currentSeason.uuid,
        sleep,
      });
      if (ranking.entries.length === 0) {
        args.warn?.(
          "Skipping league ranking re-emit after logo change: empty projection",
          {
            leagueUuid,
          },
        );
        continue;
      }

      const interestedClubUuids = registeredClubUuidsInLeague({
        teams,
        leagueUuid,
        seasonUuid: currentSeason.uuid,
        registeredClubUuids: args.registeredClubUuids,
      });
      events.push({
        event: createEventEnvelope({
          type: SamsEventType.leagueRankingUpdated,
          sourceSyncId: args.sourceSyncId,
          payload: {
            leagueUuid,
            ...(ranking.leagueName ? { leagueName: ranking.leagueName } : {}),
            seasonUuid: currentSeason.uuid,
            ...(ranking.seasonName ? { seasonName: ranking.seasonName } : {}),
            cachedAt,
            refreshState: SNAPSHOT_REFRESH_STATE,
            nextRefreshAfter: null,
            isStale: false,
            entries: ranking.entries,
          },
        }),
        additionalClubUuids: interestedClubUuids,
      });
      await sleep(200);
    } catch {
      args.warn?.(
        "Skipping league ranking re-emit after logo change: unexpected failure",
        {
          leagueUuid,
        },
      );
    }
  }

  return events;
}

export async function publishLeagueRankingsForLogoChanges(args: {
  repos: Pick<LeagueRankingRepos, "teams" | "clubs" | "leagues" | "seasons">;
  sams: ClubLogoLeagueRankingSams;
  publisher: { publish(items: PublishBatchItem[]): Promise<void> };
  publicLogoBaseUrl: string;
  sourceSyncId: string;
  logoChangedClubUuids: readonly string[];
  registeredClubUuids: ReadonlySet<string>;
  sleep?: (ms: number) => Promise<void>;
  warn?: ClubLogoLeagueRankingWarn;
}): Promise<number> {
  const events = await buildLeagueRankingPublishItemsForLogoChanges(args);
  if (events.length > 0) {
    await args.publisher.publish(events);
  }
  return events.length;
}

export function leagueUuidsForLogoChanges(args: {
  teams: SamsTeamInput[];
  changedClubUuids: ReadonlySet<string>;
  registeredClubUuids: ReadonlySet<string>;
  seasonUuid: string;
}): string[] {
  const candidateLeagues = new Set<string>();
  for (const team of args.teams) {
    if (team.seasonUuid !== args.seasonUuid) {
      continue;
    }
    if (!args.changedClubUuids.has(team.sportsclubUuid)) {
      continue;
    }
    candidateLeagues.add(team.leagueUuid);
  }

  const publishable = new Set<string>();
  for (const team of args.teams) {
    if (team.seasonUuid !== args.seasonUuid) {
      continue;
    }
    if (!candidateLeagues.has(team.leagueUuid)) {
      continue;
    }
    if (args.registeredClubUuids.has(team.sportsclubUuid)) {
      publishable.add(team.leagueUuid);
    }
  }
  return [...publishable].sort();
}

function registeredClubUuidsInLeague(args: {
  teams: SamsTeamInput[];
  leagueUuid: string;
  seasonUuid: string;
  registeredClubUuids: ReadonlySet<string>;
}): string[] {
  const interested = new Set<string>();
  for (const team of args.teams) {
    if (
      team.seasonUuid !== args.seasonUuid ||
      team.leagueUuid !== args.leagueUuid
    ) {
      continue;
    }
    if (args.registeredClubUuids.has(team.sportsclubUuid)) {
      interested.add(team.sportsclubUuid);
    }
  }
  return [...interested].sort();
}

async function resolveCurrentSeason(seasonsRepo: {
  listAll(): Promise<SamsSeasonInput[]>;
}): Promise<{ uuid: string; name: string } | undefined> {
  const seasons = await seasonsRepo.listAll();
  const current = seasons.find((season) => season.currentSeason);
  if (!current?.uuid) {
    return undefined;
  }
  return { uuid: current.uuid, name: current.name };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
