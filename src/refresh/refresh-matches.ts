import type { ClubSubscription, MatchRefreshPolicy } from "../config/schema";
import type {
  DomainEventPublisher,
  PublishBatchItem,
} from "../events/publisher";
import {
  createEventEnvelope,
  SamsEventType,
  type SamsEvent,
} from "../events/schemas";
import {
  buildMatchBlocks,
  dueRefreshDecisions,
  planMatchRefresh,
  rankingDueLeagueDecisions,
  type MatchBlock,
  type PlannedMatch,
  type RefreshDecision,
} from "../refresh/planner";
import { SNAPSHOT_REFRESH_STATE, type MatchRefreshMode } from "../refresh/mode";
import {
  buildLeagueRankingProjection,
  type LeagueRankingRepos,
  type LeagueRankingSams,
  type SamsLeagueRankingEntry,
} from "../projections/league-ranking";
import {
  buildClubMatchScheduleEvents,
  type ClubScheduleWindowMode,
} from "../projections/club-match-schedule";
import {
  buildMatchBlockProjection,
  type SamsLeagueMatch,
} from "../projections/match-block";
import { publicLogoUrl } from "../logos/preserve";
import { buildClubSeasonTeamsProjection } from "../projections/club-season-teams";
import { unwrapSamsResult } from "../sams/result";
import {
  enrichCompetitionMatchSides,
  fetchCompetitionScheduleForClubs,
  recordRegisteredCupAliases,
  type CompetitionMatchSams,
  type ResolvedCupTeam,
} from "../sync/competition-matches";
import type {
  SamsMatchInput,
  SamsSyncMetaInput,
  SamsTeamInput,
} from "@lib/db/schemas";
import type { SamsMatchUpsertInput } from "@lib/db/repositories/sams-matches-repository";
import type { SamsTeamUpsertInput } from "@lib/db/repositories/sams-teams-repository";
import { unixTtlFromNow } from "@lib/db/repository-utils";

const LEAGUE_SCHEDULE_STALE_MS = 12 * 60 * 60 * 1000;

export type MatchRefreshSams = LeagueRankingSams &
  CompetitionMatchSams & {
    getAllSeasons(args: object): Promise<{
      data?: Array<{ uuid?: string; name?: string; currentSeason?: boolean }>;
    }>;
    getAllLeagueMatches(args: {
      query: {
        page: number;
        size: number;
        "for-sportsclub"?: string;
        "for-league"?: string;
        "for-season": string;
      };
    }): Promise<{
      data?: {
        content?: Array<{
          uuid?: string;
          date?: string | null;
          time?: string | null;
          leagueUuid?: string | null;
          seasonUuid?: string | null;
          host?: string | null;
          location?: { uuid?: string | null } | null;
          _embedded?: {
            team1?: { sportsclubUuid?: string | null } | null;
            team2?: { sportsclubUuid?: string | null } | null;
          } | null;
          results?: { winner?: string | null } | null;
        }>;
        last?: boolean;
      };
    }>;
    getLeagueMatchByUuid(args: { path: { uuid: string } }): Promise<{
      data?: SamsLeagueMatch;
      error?: unknown;
    }>;
    getRankingsForLeague(args: {
      path: { uuid: string };
      query: { page: number; size: number };
    }): Promise<{
      data?: { content?: SamsLeagueRankingEntry[] };
    }>;
  };

export type MatchRefreshRepos = LeagueRankingRepos & {
  matches: {
    listAll(): Promise<SamsMatchInput[]>;
    upsert(input: SamsMatchUpsertInput): Promise<SamsMatchInput>;
  };
  teams: {
    listAll(): Promise<SamsTeamInput[]>;
    listBySportsclub?(sportsclubUuid: string): Promise<SamsTeamInput[]>;
    get(uuid: string): Promise<SamsTeamInput | null>;
    upsert(input: SamsTeamUpsertInput): Promise<SamsTeamInput>;
  };
  syncMeta: {
    get(job: string): Promise<SamsSyncMetaInput | null>;
    put(input: {
      job: string;
      status: "success" | "failure";
      durationMs: number;
      itemCount?: number;
      errorMessage?: string;
    }): Promise<unknown>;
  };
};

type LeagueMatchListItem = {
  uuid?: string;
  date?: string | null;
  time?: string | null;
  leagueUuid?: string | null;
  seasonUuid?: string | null;
  host?: string | null;
  location?: { uuid?: string | null } | null;
  _embedded?: {
    team1?: { sportsclubUuid?: string | null } | null;
    team2?: { sportsclubUuid?: string | null } | null;
  } | null;
  results?: { winner?: string | null } | null;
};

export async function refreshMatchesAndRankings(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
  publisher: DomainEventPublisher;
  clubs: ClubSubscription[];
  policy: MatchRefreshPolicy;
  publicLogoBaseUrl: string;
  sourceSyncId: string;
  mode?: MatchRefreshMode;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ dueBlocks: number; published: number; mode: MatchRefreshMode }> {
  const mode = args.mode ?? "adaptive";
  const sleep = args.sleep ?? defaultSleep;
  const now = args.now ?? new Date();
  const startedAt = Date.now();
  if (args.clubs.length === 0) {
    return { dueBlocks: 0, published: 0, mode };
  }

  const registeredClubUuids = new Set(args.clubs.map((club) => club.uuid));
  const storedMatches = await args.repos.matches.listAll();
  let planned: PlannedMatch[] = storedMatches.map(toPlannedMatch);

  let bootstrapped = false;
  let aliasUpdatedParentUuids: string[] = [];
  if (mode === "snapshot" || planned.length === 0) {
    const leaguePlanned = await fetchScheduleForClubs({ ...args, sleep });
    const competition = await fetchCompetitionSchedules({ ...args, sleep });
    aliasUpdatedParentUuids = competition.aliasUpdatedParentUuids;
    planned = mergePlanned(leaguePlanned, competition.planned);
    planned = await ensureLeagueSchedules({
      ...args,
      planned,
      leagueUuids: leagueUuidsFromPlanned(planned),
      force: true,
      sleep,
      now,
    });
    bootstrapped = mode === "adaptive";
  }

  if (mode === "snapshot") {
    const publishBatch = await buildSnapshotEvents({
      ...args,
      planned,
      sleep,
    });
    const aliasEvents = await clubSeasonTeamsEventsForParents({
      ...args,
      parentTeamUuids: aliasUpdatedParentUuids,
    });
    for (const event of aliasEvents) {
      publishBatch.push({ event });
    }
    await args.publisher.publish(publishBatch);
    await args.repos.syncMeta.put({
      job: "match-snapshot",
      status: "success",
      durationMs: Date.now() - startedAt,
      itemCount: publishBatch.length,
    });
    return { dueBlocks: 0, published: publishBatch.length, mode };
  }

  let blocks = buildMatchBlocks(planned);
  let allDecisions = planMatchRefresh({ blocks, now, policy: args.policy });
  const hotLeagueUuids = hotRegisteredClubLeagueUuids({
    blocks,
    decisions: allDecisions,
    registeredClubUuids,
  });
  if (hotLeagueUuids.length > 0) {
    planned = await ensureLeagueSchedules({
      ...args,
      planned,
      leagueUuids: hotLeagueUuids,
      force: false,
      sleep,
      now,
    });
    blocks = buildMatchBlocks(planned);
    allDecisions = planMatchRefresh({ blocks, now, policy: args.policy });
  }

  const competitionRefresh = await ensureCompetitionSchedules({
    ...args,
    planned,
    force: false,
    sleep,
    now,
  });
  if (competitionRefresh.planned !== planned) {
    planned = competitionRefresh.planned;
    blocks = buildMatchBlocks(planned);
    allDecisions = planMatchRefresh({ blocks, now, policy: args.policy });
  }
  if (competitionRefresh.aliasUpdatedParentUuids.length > 0) {
    aliasUpdatedParentUuids = [
      ...new Set([
        ...aliasUpdatedParentUuids,
        ...competitionRefresh.aliasUpdatedParentUuids,
      ]),
    ].sort();
  }

  const decisions = dueRefreshDecisions(allDecisions);
  const publishBatch: PublishBatchItem[] = [];
  const affectedClubUuids = new Set<string>();

  if (bootstrapped) {
    for (const club of args.clubs) {
      affectedClubUuids.add(club.uuid);
    }
  }

  for (const decision of decisions) {
    const block = blocks.find((item) => item.id === decision.matchBlockId);
    if (!block || !blockIntersectsRegisteredClubs(block, registeredClubUuids)) {
      continue;
    }
    if (!decision.shouldRefreshMatches) {
      continue;
    }

    const rawMatches: SamsLeagueMatch[] = [];
    const storedByUuid = new Map(
      (await args.repos.matches.listAll()).map((match) => [match.uuid, match]),
    );
    const teamByUuidCache = new Map<string, ResolvedCupTeam>();
    for (const matchUuid of block.matchUuids) {
      const detail = await fetchMatchDetail({
        sams: args.sams,
        matchUuid,
        series: block.series,
      });
      if (!detail?.uuid) {
        continue;
      }

      let sportsclubUuids = [
        ...new Set(
          [
            detail._embedded?.team1?.sportsclubUuid,
            detail._embedded?.team2?.sportsclubUuid,
          ].filter((uuid): uuid is string => !!uuid),
        ),
      ];
      let enriched: SamsLeagueMatch =
        block.series === "competition"
          ? {
              ...detail,
              series: "competition",
              ...(block.competitionUuid
                ? { competitionUuid: block.competitionUuid }
                : {}),
              ...(block.competitionName
                ? { competitionName: block.competitionName }
                : {}),
            }
          : { ...detail, series: "league" };

      if (block.series === "competition") {
        const previous = storedByUuid.get(matchUuid);
        const previousEmbedded = parseStoredCompetitionEmbedded(
          previous?.rawJson,
        );
        const sides = await enrichCompetitionMatchSides({
          sams: args.sams,
          match: {
            uuid: detail.uuid,
            date: detail.date,
            time: detail.time,
            competitionUuid: detail.competitionUuid ?? block.competitionUuid,
            seasonUuid: detail.seasonUuid,
            host: detail.host,
            location: detail.location
              ? { uuid: detail.location.uuid }
              : undefined,
            _embedded: detail._embedded,
            results: detail.results,
          },
          teamByUuidCache,
          sleep,
          previousEmbedded,
        });
        sportsclubUuids =
          sides.sportsclubUuids.length > 0
            ? sides.sportsclubUuids
            : (previous?.sportsclubUuids ?? sportsclubUuids);
        enriched = {
          ...enriched,
          _embedded: toSamsLeagueMatchShape({
            uuid: detail.uuid,
            _embedded: sides._embedded,
          })._embedded,
        };
        const seasonUuid =
          detail.seasonUuid ??
          previous?.seasonUuid ??
          (await resolveCurrentSeason(args))?.uuid;
        if (seasonUuid) {
          await recordRegisteredCupAliases({
            repos: args.repos,
            sides: [sides.team1, sides.team2],
            registeredClubUuids,
            seasonUuid,
            competitionUuid: block.competitionUuid,
          });
        }
      }

      await args.repos.matches.upsert({
        uuid: detail.uuid,
        series: block.series,
        ...(detail.date ? { date: detail.date } : {}),
        ...(detail.time ? { time: detail.time } : {}),
        ...(detail.leagueUuid ? { leagueUuid: detail.leagueUuid } : {}),
        ...(block.competitionUuid
          ? { competitionUuid: block.competitionUuid }
          : {}),
        ...(block.competitionName
          ? { competitionName: block.competitionName }
          : {}),
        ...(detail.seasonUuid ? { seasonUuid: detail.seasonUuid } : {}),
        ...(detail.location?.uuid
          ? { locationUuid: detail.location.uuid }
          : {}),
        sportsclubUuids,
        hasResult: Boolean(detail.results?.winner),
        matchBlockId: block.id,
        rawJson: JSON.stringify(enriched),
        ttl: unixTtlFromNow(30),
      });
      rawMatches.push(enriched);
      await sleep(200);
    }

    const matches = await buildMatchBlockProjection({
      matches: rawMatches,
      repos: args.repos,
      publicLogoBaseUrl: args.publicLogoBaseUrl,
    });

    const cachedAt = new Date().toISOString();
    publishBatch.push({
      event: createEventEnvelope({
        type: SamsEventType.matchBlockUpdated,
        sourceSyncId: args.sourceSyncId,
        payload: {
          matchBlockId: block.id,
          series: block.series,
          ...(block.leagueUuid ? { leagueUuid: block.leagueUuid } : {}),
          ...(block.competitionUuid
            ? { competitionUuid: block.competitionUuid }
            : {}),
          ...(block.competitionName
            ? { competitionName: block.competitionName }
            : {}),
          date: block.date,
          refreshState: decision.state,
          cachedAt,
          nextRefreshAfter: decision.nextRefreshAfter,
          isStale: false,
          matchUuids: block.matchUuids,
          matches,
        },
      }),
    });

    for (const clubUuid of block.sportsclubUuids) {
      if (registeredClubUuids.has(clubUuid)) {
        affectedClubUuids.add(clubUuid);
      }
    }
  }

  const preferredRankingBlockIds = new Set(
    blocks
      .filter((block) =>
        blockIntersectsRegisteredClubs(block, registeredClubUuids),
      )
      .map((block) => block.id),
  );
  const rankingDecisions = rankingDueLeagueDecisions(
    allDecisions,
    preferredRankingBlockIds,
  );
  const resolvedSeasonUuid =
    storedMatches.find((match) => match.seasonUuid)?.seasonUuid ??
    (await resolveCurrentSeason(args))?.uuid ??
    "unknown";

  for (const decision of rankingDecisions) {
    if (!decision.leagueUuid) {
      continue;
    }
    const block = blocks.find((item) => item.id === decision.matchBlockId);
    const { data: rankingData } = await args.sams.getRankingsForLeague({
      path: { uuid: decision.leagueUuid },
      query: { page: 0, size: 100 },
    });
    const ranking = await buildLeagueRankingProjection({
      entries: rankingData?.content ?? [],
      repos: args.repos,
      sams: args.sams,
      publicLogoBaseUrl: args.publicLogoBaseUrl,
      leagueUuid: decision.leagueUuid,
      seasonUuid: resolvedSeasonUuid,
      sleep,
    });
    const interestedClubUuids = interestedRegisteredClubUuids({
      planned,
      leagueUuid: decision.leagueUuid,
      registeredClubUuids,
    });
    const cachedAt = new Date().toISOString();
    publishBatch.push({
      event: createEventEnvelope({
        type: SamsEventType.leagueRankingUpdated,
        sourceSyncId: args.sourceSyncId,
        payload: {
          leagueUuid: decision.leagueUuid,
          ...(ranking.leagueName ? { leagueName: ranking.leagueName } : {}),
          seasonUuid: resolvedSeasonUuid,
          ...(ranking.seasonName ? { seasonName: ranking.seasonName } : {}),
          cachedAt,
          refreshState: decision.state,
          nextRefreshAfter: decision.nextRefreshAfter,
          isStale: false,
          ...(block ? { sourceMatchBlockId: block.id } : {}),
          entries: ranking.entries,
        },
      }),
      additionalClubUuids: interestedClubUuids,
    });
    await sleep(200);
  }

  if (affectedClubUuids.size > 0) {
    const scheduleEvents = await scheduleEventsForClubs({
      ...args,
      clubUuids: affectedClubUuids,
    });
    for (const event of scheduleEvents) {
      publishBatch.push({ event });
    }
  }

  if (aliasUpdatedParentUuids.length > 0) {
    const aliasEvents = await clubSeasonTeamsEventsForParents({
      ...args,
      parentTeamUuids: aliasUpdatedParentUuids,
    });
    for (const event of aliasEvents) {
      publishBatch.push({ event });
    }
  }

  await args.publisher.publish(publishBatch);
  await args.repos.syncMeta.put({
    job: "match-refresh",
    status: "success",
    durationMs: Date.now() - startedAt,
    itemCount: publishBatch.length,
  });
  return { dueBlocks: decisions.length, published: publishBatch.length, mode };
}

async function buildSnapshotEvents(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
  clubs: ClubSubscription[];
  publicLogoBaseUrl: string;
  sourceSyncId: string;
  planned: PlannedMatch[];
  now?: Date;
  sleep: (ms: number) => Promise<void>;
}): Promise<PublishBatchItem[]> {
  const publishBatch: PublishBatchItem[] = [];
  const season = await resolveCurrentSeason(args);
  const cachedAt = new Date().toISOString();
  const leagueUuids = leagueUuidsFromPlanned(args.planned);
  const registeredClubUuids = new Set(args.clubs.map((club) => club.uuid));

  if (season) {
    for (const leagueUuid of leagueUuids) {
      const { data: rankingData } = await args.sams.getRankingsForLeague({
        path: { uuid: leagueUuid },
        query: { page: 0, size: 100 },
      });
      const ranking = await buildLeagueRankingProjection({
        entries: rankingData?.content ?? [],
        repos: args.repos,
        sams: args.sams,
        publicLogoBaseUrl: args.publicLogoBaseUrl,
        leagueUuid,
        seasonUuid: season.uuid,
        sleep: args.sleep,
      });
      publishBatch.push({
        event: createEventEnvelope({
          type: SamsEventType.leagueRankingUpdated,
          sourceSyncId: args.sourceSyncId,
          payload: {
            leagueUuid,
            ...(ranking.leagueName ? { leagueName: ranking.leagueName } : {}),
            seasonUuid: season.uuid,
            ...(ranking.seasonName ? { seasonName: ranking.seasonName } : {}),
            cachedAt,
            refreshState: SNAPSHOT_REFRESH_STATE,
            nextRefreshAfter: null,
            isStale: false,
            entries: ranking.entries,
          },
        }),
        additionalClubUuids: interestedRegisteredClubUuids({
          planned: args.planned,
          leagueUuid,
          registeredClubUuids,
        }),
      });
      await args.sleep(200);
    }
  }

  const clubUuids = new Set(args.clubs.map((club) => club.uuid));
  const scheduleEvents = await scheduleEventsForClubs({
    ...args,
    clubUuids,
    scheduleWindowMode: "fullSeason",
  });
  for (const event of scheduleEvents) {
    publishBatch.push({ event });
  }
  return publishBatch;
}

async function scheduleEventsForClubs(args: {
  repos: MatchRefreshRepos;
  clubs: ClubSubscription[];
  publicLogoBaseUrl: string;
  sourceSyncId: string;
  sams: MatchRefreshSams;
  clubUuids: Iterable<string>;
  scheduleWindowMode?: ClubScheduleWindowMode;
  now?: Date;
}): Promise<SamsEvent[]> {
  const season = await resolveCurrentSeason(args);
  if (!season) {
    return [];
  }
  return buildClubMatchScheduleEvents({
    clubUuids: args.clubUuids,
    clubs: args.clubs,
    storedMatches: await args.repos.matches.listAll(),
    repos: args.repos,
    publicLogoBaseUrl: args.publicLogoBaseUrl,
    season,
    sourceSyncId: args.sourceSyncId,
    cachedAt: new Date().toISOString(),
    windowMode: args.scheduleWindowMode,
    now: args.now,
  });
}

function toPlannedMatch(match: SamsMatchInput): PlannedMatch {
  const series =
    match.series === "competition" || match.competitionUuid
      ? ("competition" as const)
      : ("league" as const);
  return {
    uuid: match.uuid,
    date: match.date ?? null,
    time: match.time ?? null,
    series,
    leagueUuid: match.leagueUuid ?? null,
    competitionUuid: match.competitionUuid ?? null,
    ...(match.competitionName
      ? { competitionName: match.competitionName }
      : {}),
    locationUuid: match.locationUuid,
    hasResult: match.hasResult,
    sportsclubUuids: match.sportsclubUuids,
  };
}

function mergePlanned(...groups: PlannedMatch[][]): PlannedMatch[] {
  const byUuid = new Map<string, PlannedMatch>();
  for (const group of groups) {
    for (const match of group) {
      byUuid.set(match.uuid, match);
    }
  }
  return [...byUuid.values()];
}

function leagueUuidsFromPlanned(planned: PlannedMatch[]): string[] {
  return [
    ...new Set(
      planned.flatMap((match) =>
        match.series === "league" && match.leagueUuid ? [match.leagueUuid] : [],
      ),
    ),
  ].sort();
}

function leagueScheduleJobKey(leagueUuid: string): string {
  return `league-schedule-${leagueUuid}`;
}

function blockIntersectsRegisteredClubs(
  block: MatchBlock,
  registeredClubUuids: ReadonlySet<string>,
): boolean {
  return block.sportsclubUuids.some((uuid) => registeredClubUuids.has(uuid));
}

function hotRegisteredClubLeagueUuids(args: {
  blocks: MatchBlock[];
  decisions: RefreshDecision[];
  registeredClubUuids: ReadonlySet<string>;
}): string[] {
  const decisionByBlockId = new Map(
    args.decisions.map((decision) => [decision.matchBlockId, decision]),
  );
  const leagueUuids = new Set<string>();
  for (const block of args.blocks) {
    if (block.series !== "league" || !block.leagueUuid) {
      continue;
    }
    if (!blockIntersectsRegisteredClubs(block, args.registeredClubUuids)) {
      continue;
    }
    const decision = decisionByBlockId.get(block.id);
    if (!decision?.shouldRefreshMatches) {
      continue;
    }
    leagueUuids.add(block.leagueUuid);
  }
  return [...leagueUuids].sort();
}

async function fetchMatchDetail(args: {
  sams: MatchRefreshSams;
  matchUuid: string;
  series: "league" | "competition";
}): Promise<SamsLeagueMatch | undefined> {
  if (args.series === "competition") {
    const { data, error } = unwrapSamsResult(
      await args.sams.getCompetitionMatchByUuid({
        path: { uuid: args.matchUuid },
      }),
    );
    if (error || !data?.uuid) {
      return undefined;
    }
    return toSamsLeagueMatchShape(data);
  }
  const { data, error } = unwrapSamsResult(
    await args.sams.getLeagueMatchByUuid({ path: { uuid: args.matchUuid } }),
  );
  if (error || !data?.uuid) {
    return undefined;
  }
  return data;
}

function parseStoredCompetitionEmbedded(rawJson: string | undefined):
  | {
      team1?: {
        uuid?: string | null;
        name?: string | null;
        sportsclubUuid?: string | null;
      } | null;
      team2?: {
        uuid?: string | null;
        name?: string | null;
        sportsclubUuid?: string | null;
      } | null;
    }
  | undefined {
  if (!rawJson) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawJson) as {
      _embedded?: {
        team1?: {
          uuid?: string | null;
          name?: string | null;
          sportsclubUuid?: string | null;
        } | null;
        team2?: {
          uuid?: string | null;
          name?: string | null;
          sportsclubUuid?: string | null;
        } | null;
      } | null;
    };
    return parsed._embedded ?? undefined;
  } catch {
    return undefined;
  }
}

function toSamsLeagueMatchShape(match: {
  uuid: string;
  date?: string | null;
  time?: string | null;
  competitionUuid?: string | null;
  competitionName?: string | null;
  seasonUuid?: string | null;
  host?: string | null;
  location?: SamsLeagueMatch["location"];
  _embedded?: {
    team1?: {
      uuid?: string | null;
      name?: string | null;
      sportsclubUuid?: string | null;
    } | null;
    team2?: {
      uuid?: string | null;
      name?: string | null;
      sportsclubUuid?: string | null;
    } | null;
  } | null;
  results?: SamsLeagueMatch["results"];
}): SamsLeagueMatch {
  return {
    uuid: match.uuid,
    ...(match.date !== undefined ? { date: match.date } : {}),
    ...(match.time !== undefined ? { time: match.time } : {}),
    series: "competition",
    ...(match.competitionUuid
      ? { competitionUuid: match.competitionUuid }
      : {}),
    ...(match.competitionName
      ? { competitionName: match.competitionName }
      : {}),
    ...(match.seasonUuid !== undefined ? { seasonUuid: match.seasonUuid } : {}),
    ...(match.host !== undefined ? { host: match.host } : {}),
    ...(match.location ? { location: match.location } : {}),
    ...(match.results !== undefined ? { results: match.results } : {}),
    _embedded: {
      ...(match._embedded?.team1?.uuid && match._embedded.team1.name
        ? {
            team1: {
              uuid: match._embedded.team1.uuid,
              name: match._embedded.team1.name,
              ...(match._embedded.team1.sportsclubUuid
                ? { sportsclubUuid: match._embedded.team1.sportsclubUuid }
                : {}),
            },
          }
        : {}),
      ...(match._embedded?.team2?.uuid && match._embedded.team2.name
        ? {
            team2: {
              uuid: match._embedded.team2.uuid,
              name: match._embedded.team2.name,
              ...(match._embedded.team2.sportsclubUuid
                ? { sportsclubUuid: match._embedded.team2.sportsclubUuid }
                : {}),
            },
          }
        : {}),
    },
  };
}

async function fetchCompetitionSchedules(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
  clubs: ClubSubscription[];
  sleep: (ms: number) => Promise<void>;
}): Promise<{ planned: PlannedMatch[]; aliasUpdatedParentUuids: string[] }> {
  const { data: seasons } = await args.sams.getAllSeasons({});
  const currentSeason = seasons?.find((season) => season.currentSeason);
  if (!currentSeason?.uuid) {
    return { planned: [], aliasUpdatedParentUuids: [] };
  }
  const registeredClubUuids = new Set(args.clubs.map((club) => club.uuid));
  const fetched = await fetchCompetitionScheduleForClubs({
    sams: args.sams,
    repos: args.repos,
    clubUuids: args.clubs.map((club) => club.uuid),
    seasonUuid: currentSeason.uuid,
    registeredClubUuids,
    sleep: args.sleep,
  });
  await args.repos.syncMeta.put({
    job: "competition-schedule",
    status: "success",
    durationMs: 0,
    itemCount: fetched.planned.length,
  });
  return fetched;
}

async function ensureCompetitionSchedules(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
  clubs: ClubSubscription[];
  planned: PlannedMatch[];
  force: boolean;
  sleep: (ms: number) => Promise<void>;
  now: Date;
}): Promise<{ planned: PlannedMatch[]; aliasUpdatedParentUuids: string[] }> {
  const meta = await args.repos.syncMeta.get("competition-schedule");
  const stale =
    !meta?.updatedAt ||
    args.now.getTime() - new Date(meta.updatedAt).getTime() >=
      LEAGUE_SCHEDULE_STALE_MS;
  if (!args.force && !stale) {
    return { planned: args.planned, aliasUpdatedParentUuids: [] };
  }
  const fetched = await fetchCompetitionSchedules(args);
  return {
    planned: mergePlanned(args.planned, fetched.planned),
    aliasUpdatedParentUuids: fetched.aliasUpdatedParentUuids,
  };
}

async function clubSeasonTeamsEventsForParents(args: {
  repos: MatchRefreshRepos;
  clubs: ClubSubscription[];
  publicLogoBaseUrl: string;
  sourceSyncId: string;
  sams: MatchRefreshSams;
  parentTeamUuids: string[];
}): Promise<SamsEvent[]> {
  if (args.parentTeamUuids.length === 0) {
    return [];
  }
  const season = await resolveCurrentSeason(args);
  if (!season) {
    return [];
  }
  const parents = (
    await Promise.all(
      args.parentTeamUuids.map((uuid) => args.repos.teams.get(uuid)),
    )
  ).filter((team): team is SamsTeamInput => team !== null);
  if (parents.length === 0) {
    return [];
  }

  const sportsclubUuids = [
    ...new Set(parents.map((team) => team.sportsclubUuid)),
  ];
  const storedClubs = await args.repos.clubs.listAll();
  const clubByUuid = new Map(
    storedClubs.map((club) => [club.sportsclubUuid, club]),
  );
  const subscriptionByUuid = new Map(
    args.clubs.map((club) => [club.uuid, club]),
  );
  const events: SamsEvent[] = [];

  for (const sportsclubUuid of sportsclubUuids) {
    const subscription = subscriptionByUuid.get(sportsclubUuid);
    const storedClub = clubByUuid.get(sportsclubUuid);
    if (!subscription || !storedClub) {
      continue;
    }
    const teams = args.repos.teams.listBySportsclub
      ? await args.repos.teams.listBySportsclub(sportsclubUuid)
      : (await args.repos.teams.listAll()).filter(
          (team) => team.sportsclubUuid === sportsclubUuid,
        );
    events.push(
      createEventEnvelope({
        type: SamsEventType.clubSeasonTeamsUpdated,
        sourceSyncId: args.sourceSyncId,
        payload: buildClubSeasonTeamsProjection({
          club: {
            sportsclubUuid: storedClub.sportsclubUuid,
            name: storedClub.name,
            nameSlug: storedClub.nameSlug,
            ...(storedClub.associationUuid
              ? { associationUuid: storedClub.associationUuid }
              : {}),
            ...(storedClub.associationName
              ? { associationName: storedClub.associationName }
              : {}),
            logoUrl: publicLogoUrl({
              publicBaseUrl: args.publicLogoBaseUrl,
              logoS3Key: storedClub.logoS3Key,
              fallbackImageLink: storedClub.logoImageLink,
            }),
          },
          teams,
          season,
        }),
      }),
    );
  }
  return events;
}

function interestedRegisteredClubUuids(args: {
  planned: PlannedMatch[];
  leagueUuid: string;
  registeredClubUuids: ReadonlySet<string>;
}): string[] {
  const interested = new Set<string>();
  for (const match of args.planned) {
    if (match.leagueUuid !== args.leagueUuid) {
      continue;
    }
    for (const clubUuid of match.sportsclubUuids) {
      if (args.registeredClubUuids.has(clubUuid)) {
        interested.add(clubUuid);
      }
    }
  }
  return [...interested].sort();
}

function hasLeagueWideCoverage(args: {
  planned: PlannedMatch[];
  leagueUuid: string;
  registeredClubUuids: ReadonlySet<string>;
}): boolean {
  return args.planned.some(
    (match) =>
      match.leagueUuid === args.leagueUuid &&
      match.sportsclubUuids.every(
        (uuid) => !args.registeredClubUuids.has(uuid),
      ),
  );
}

async function ensureLeagueSchedules(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
  clubs: ClubSubscription[];
  planned: PlannedMatch[];
  leagueUuids: string[];
  force: boolean;
  sleep: (ms: number) => Promise<void>;
  now: Date;
}): Promise<PlannedMatch[]> {
  if (args.leagueUuids.length === 0) {
    return args.planned;
  }

  const { data: seasons } = await args.sams.getAllSeasons({});
  const currentSeason = seasons?.find((season) => season.currentSeason);
  if (!currentSeason?.uuid) {
    return args.planned;
  }

  const registeredClubUuids = new Set(args.clubs.map((club) => club.uuid));
  const plannedByUuid = new Map(
    args.planned.map((match) => [match.uuid, match]),
  );

  for (const leagueUuid of args.leagueUuids) {
    const meta = await args.repos.syncMeta.get(
      leagueScheduleJobKey(leagueUuid),
    );
    const stale =
      !meta?.updatedAt ||
      args.now.getTime() - new Date(meta.updatedAt).getTime() >=
        LEAGUE_SCHEDULE_STALE_MS;
    const missingCoverage = !hasLeagueWideCoverage({
      planned: [...plannedByUuid.values()],
      leagueUuid,
      registeredClubUuids,
    });
    if (!args.force && !stale && !missingCoverage) {
      continue;
    }

    const fetched = await fetchMatchesForQuery({
      sams: args.sams,
      repos: args.repos,
      sleep: args.sleep,
      query: {
        "for-league": leagueUuid,
        "for-season": currentSeason.uuid,
      },
    });
    for (const match of fetched) {
      plannedByUuid.set(match.uuid, match);
    }
    await args.repos.syncMeta.put({
      job: leagueScheduleJobKey(leagueUuid),
      status: "success",
      durationMs: 0,
      itemCount: fetched.length,
    });
  }

  return [...plannedByUuid.values()];
}

async function fetchScheduleForClubs(args: {
  sams: MatchRefreshSams;
  clubs: ClubSubscription[];
  repos: MatchRefreshRepos;
  sleep: (ms: number) => Promise<void>;
}): Promise<PlannedMatch[]> {
  const { data: seasons } = await args.sams.getAllSeasons({});
  const currentSeason = seasons?.find((season) => season.currentSeason);
  if (!currentSeason?.uuid) {
    return [];
  }

  const plannedByUuid = new Map<string, PlannedMatch>();
  for (const club of args.clubs) {
    const fetched = await fetchMatchesForQuery({
      sams: args.sams,
      repos: args.repos,
      sleep: args.sleep,
      query: {
        "for-sportsclub": club.uuid,
        "for-season": currentSeason.uuid,
      },
    });
    for (const match of fetched) {
      plannedByUuid.set(match.uuid, match);
    }
  }
  return [...plannedByUuid.values()];
}

async function fetchMatchesForQuery(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
  sleep: (ms: number) => Promise<void>;
  query: {
    "for-sportsclub"?: string;
    "for-league"?: string;
    "for-season": string;
  };
}): Promise<PlannedMatch[]> {
  const planned: PlannedMatch[] = [];
  let page = 0;
  let hasMore = true;
  while (hasMore) {
    const { data } = await args.sams.getAllLeagueMatches({
      query: {
        page,
        size: 100,
        ...args.query,
      },
    });
    for (const match of data?.content ?? []) {
      const plannedMatch = await upsertListedMatch({
        repos: args.repos,
        match,
      });
      if (plannedMatch) {
        planned.push(plannedMatch);
      }
    }
    page += 1;
    hasMore = data?.last !== true;
    if (hasMore) {
      await args.sleep(500);
    }
  }
  return planned;
}

async function upsertListedMatch(args: {
  repos: MatchRefreshRepos;
  match: LeagueMatchListItem;
}): Promise<PlannedMatch | null> {
  if (!args.match.uuid) {
    return null;
  }
  const sportsclubUuids = [
    ...new Set(
      [
        args.match._embedded?.team1?.sportsclubUuid,
        args.match._embedded?.team2?.sportsclubUuid,
      ].filter((uuid): uuid is string => !!uuid),
    ),
  ];
  await args.repos.matches.upsert({
    uuid: args.match.uuid,
    series: "league",
    ...(args.match.date ? { date: args.match.date } : {}),
    ...(args.match.time ? { time: args.match.time } : {}),
    ...(args.match.leagueUuid ? { leagueUuid: args.match.leagueUuid } : {}),
    ...(args.match.seasonUuid ? { seasonUuid: args.match.seasonUuid } : {}),
    ...(args.match.location?.uuid
      ? { locationUuid: args.match.location.uuid }
      : {}),
    sportsclubUuids,
    hasResult: Boolean(args.match.results?.winner),
    rawJson: JSON.stringify({ ...args.match, series: "league" }),
    ttl: unixTtlFromNow(30),
  });
  return {
    uuid: args.match.uuid,
    date: args.match.date ?? null,
    time: args.match.time ?? null,
    series: "league",
    leagueUuid: args.match.leagueUuid ?? null,
    competitionUuid: null,
    locationUuid: args.match.location?.uuid,
    hasResult: Boolean(args.match.results?.winner),
    sportsclubUuids,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveCurrentSeason(args: {
  sams: MatchRefreshSams;
  repos: MatchRefreshRepos;
}): Promise<{ uuid: string; name: string; current: boolean } | undefined> {
  const storedSeasons = await args.repos.seasons.listAll();
  const storedCurrent = storedSeasons.find((season) => season.currentSeason);
  if (storedCurrent?.uuid && storedCurrent.name) {
    return {
      uuid: storedCurrent.uuid,
      name: storedCurrent.name,
      current: true,
    };
  }

  const { data: seasons } = await args.sams.getAllSeasons({});
  const currentSeason = seasons?.find((season) => season.currentSeason);
  if (currentSeason?.uuid && currentSeason.name) {
    return {
      uuid: currentSeason.uuid,
      name: currentSeason.name,
      current: true,
    };
  }
  return undefined;
}
