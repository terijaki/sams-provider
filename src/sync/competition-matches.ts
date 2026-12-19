import type { SamsMatchUpsertInput } from "@lib/db/repositories/sams-matches-repository";
import type { SamsMatchInput } from "@lib/db/schemas";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import type { PlannedMatch } from "../refresh/planner";
import { upsertSeasonalAliasOnParent, type TeamAliasRepos } from "./seasonal-aliases";

export type CompetitionMatchListItem = {
  uuid?: string;
  date?: string | null;
  time?: string | null;
  competitionUuid?: string | null;
  seasonUuid?: string | null;
  host?: string | null;
  location?: { uuid?: string | null } | null;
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
  results?: { winner?: string | null } | null;
};

export type CompetitionMatchDetail = CompetitionMatchListItem & {
  uuid: string;
  competitionName?: string | null;
};

export type CompetitionMatchSams = {
  getAllCompetitionMatchesWithFilter(args: {
    query: {
      page: number;
      size: number;
      "for-sportsclub"?: string;
      "for-season": string;
    };
  }): Promise<{
    data?: {
      content?: CompetitionMatchListItem[];
      last?: boolean;
    };
  }>;
  getCompetitionMatchByUuid(args: { path: { uuid: string } }): Promise<{
    data?: CompetitionMatchDetail;
    error?: unknown;
  }>;
  getCompetitionByUuid(args: { path: { uuid: string } }): Promise<{
    data?: { uuid?: string; name?: string | null };
    error?: unknown;
  }>;
  getTeamByUuid(args: { path: { uuid: string } }): Promise<{
    data?: {
      uuid?: string;
      name?: string;
      sportsclubUuid?: string | null;
      associationUuid?: string | null;
      masterTeamUuid?: string | null;
    };
    error?: unknown;
  }>;
};

export type CompetitionMatchRepos = TeamAliasRepos & {
  matches: {
    upsert(input: SamsMatchUpsertInput): Promise<SamsMatchInput>;
  };
};

export type ResolvedCupTeam = {
  uuid: string;
  name?: string;
  sportsclubUuid?: string;
  masterTeamUuid?: string;
};

/**
 * Fetch competition matches for registered clubs in the current season, enrich team
 * sides (sportsclubUuid / masterTeamUuid), store seasonal aliases on parent league
 * teams, and return planned matches for the refresh planner.
 */
export async function fetchCompetitionScheduleForClubs(args: {
  sams: CompetitionMatchSams;
  repos: CompetitionMatchRepos;
  clubUuids: string[];
  seasonUuid: string;
  registeredClubUuids: ReadonlySet<string>;
  sleep: (ms: number) => Promise<void>;
  competitionNameByUuid?: Map<string, string>;
  teamByUuidCache?: Map<string, ResolvedCupTeam>;
}): Promise<{
  planned: PlannedMatch[];
  aliasUpdatedParentUuids: string[];
}> {
  const competitionNameByUuid = args.competitionNameByUuid ?? new Map<string, string>();
  const teamByUuidCache = args.teamByUuidCache ?? new Map<string, ResolvedCupTeam>();
  const plannedByUuid = new Map<string, PlannedMatch>();
  const aliasUpdatedParents = new Set<string>();

  for (const clubUuid of args.clubUuids) {
    let page = 0;
    let hasMore = true;
    while (hasMore) {
      const { data } = await args.sams.getAllCompetitionMatchesWithFilter({
        query: {
          page,
          size: 100,
          "for-sportsclub": clubUuid,
          "for-season": args.seasonUuid,
        },
      });
      for (const match of data?.content ?? []) {
        const result = await upsertCompetitionMatch({
          sams: args.sams,
          repos: args.repos,
          match,
          seasonUuid: args.seasonUuid,
          registeredClubUuids: args.registeredClubUuids,
          competitionNameByUuid,
          teamByUuidCache,
          sleep: args.sleep,
        });
        if (result) {
          plannedByUuid.set(result.planned.uuid, result.planned);
          for (const parentUuid of result.aliasUpdatedParentUuids) {
            aliasUpdatedParents.add(parentUuid);
          }
        }
      }
      page += 1;
      hasMore = data?.last !== true;
      if (hasMore) {
        await args.sleep(500);
      }
    }
  }

  return {
    planned: [...plannedByUuid.values()],
    aliasUpdatedParentUuids: [...aliasUpdatedParents].sort(),
  };
}

export async function upsertCompetitionMatch(args: {
  sams: CompetitionMatchSams;
  repos: CompetitionMatchRepos;
  match: CompetitionMatchListItem;
  seasonUuid: string;
  registeredClubUuids: ReadonlySet<string>;
  competitionNameByUuid: Map<string, string>;
  teamByUuidCache: Map<string, ResolvedCupTeam>;
  sleep: (ms: number) => Promise<void>;
}): Promise<{ planned: PlannedMatch; aliasUpdatedParentUuids: string[] } | null> {
  if (!args.match.uuid) {
    return null;
  }

  const competitionUuid = args.match.competitionUuid?.trim() || undefined;
  const competitionName = competitionUuid
    ? await resolveCompetitionName({
        sams: args.sams,
        competitionUuid,
        cache: args.competitionNameByUuid,
        sleep: args.sleep,
      })
    : undefined;

  const team1 = await resolveCupTeamSide({
    sams: args.sams,
    side: args.match._embedded?.team1 ?? undefined,
    cache: args.teamByUuidCache,
    sleep: args.sleep,
  });
  const team2 = await resolveCupTeamSide({
    sams: args.sams,
    side: args.match._embedded?.team2 ?? undefined,
    cache: args.teamByUuidCache,
    sleep: args.sleep,
  });

  const sportsclubUuids = [
    ...new Set(
      [team1?.sportsclubUuid, team2?.sportsclubUuid].filter((uuid): uuid is string => !!uuid),
    ),
  ];

  const aliasUpdatedParentUuids: string[] = [];
  for (const side of [team1, team2]) {
    if (!side?.uuid || !side.sportsclubUuid || !side.masterTeamUuid) {
      continue;
    }
    if (!args.registeredClubUuids.has(side.sportsclubUuid)) {
      continue;
    }
    const updated = await upsertSeasonalAliasOnParent({
      repos: args.repos,
      parentTeamUuid: side.masterTeamUuid,
      alias: {
        uuid: side.uuid,
        seasonUuid: args.seasonUuid,
        ...(competitionUuid ? { competitionUuid } : {}),
      },
    });
    if (updated) {
      aliasUpdatedParentUuids.push(updated.uuid);
    }
  }

  const enriched = {
    ...args.match,
    series: "competition" as const,
    ...(competitionUuid ? { competitionUuid } : {}),
    ...(competitionName ? { competitionName } : {}),
    _embedded: {
      ...args.match._embedded,
      ...(team1
        ? {
            team1: {
              uuid: team1.uuid,
              name: team1.name ?? args.match._embedded?.team1?.name ?? team1.uuid,
              ...(team1.sportsclubUuid ? { sportsclubUuid: team1.sportsclubUuid } : {}),
            },
          }
        : {}),
      ...(team2
        ? {
            team2: {
              uuid: team2.uuid,
              name: team2.name ?? args.match._embedded?.team2?.name ?? team2.uuid,
              ...(team2.sportsclubUuid ? { sportsclubUuid: team2.sportsclubUuid } : {}),
            },
          }
        : {}),
    },
  };

  await args.repos.matches.upsert({
    uuid: args.match.uuid,
    series: "competition",
    ...(args.match.date ? { date: args.match.date } : {}),
    ...(args.match.time ? { time: args.match.time } : {}),
    ...(competitionUuid ? { competitionUuid } : {}),
    ...(competitionName ? { competitionName } : {}),
    ...(args.match.seasonUuid
      ? { seasonUuid: args.match.seasonUuid }
      : { seasonUuid: args.seasonUuid }),
    ...(args.match.location?.uuid ? { locationUuid: args.match.location.uuid } : {}),
    sportsclubUuids,
    hasResult: Boolean(args.match.results?.winner),
    rawJson: JSON.stringify(enriched),
    ttl: unixTtlFromNow(30),
  });

  return {
    planned: {
      uuid: args.match.uuid,
      date: args.match.date ?? null,
      time: args.match.time ?? null,
      series: "competition",
      leagueUuid: null,
      competitionUuid: competitionUuid ?? null,
      ...(competitionName ? { competitionName } : {}),
      locationUuid: args.match.location?.uuid,
      hasResult: Boolean(args.match.results?.winner),
      sportsclubUuids,
    },
    aliasUpdatedParentUuids,
  };
}

export async function resolveCupTeamSide(args: {
  sams: CompetitionMatchSams;
  side:
    | {
        uuid?: string | null;
        name?: string | null;
        sportsclubUuid?: string | null;
      }
    | undefined;
  cache: Map<string, ResolvedCupTeam>;
  sleep: (ms: number) => Promise<void>;
}): Promise<ResolvedCupTeam | undefined> {
  const uuid = args.side?.uuid?.trim();
  if (!uuid) {
    return undefined;
  }

  const cached = args.cache.get(uuid);
  if (cached) {
    return {
      ...cached,
      name: cached.name ?? args.side?.name?.trim() ?? undefined,
      sportsclubUuid: cached.sportsclubUuid ?? args.side?.sportsclubUuid?.trim() ?? undefined,
    };
  }

  const listSportsclub = args.side?.sportsclubUuid?.trim() || undefined;
  const { data } = await args.sams.getTeamByUuid({ path: { uuid } });
  await args.sleep(200);

  const resolved: ResolvedCupTeam = {
    uuid,
    name: data?.name?.trim() || args.side?.name?.trim() || undefined,
    sportsclubUuid: data?.sportsclubUuid?.trim() || listSportsclub,
    ...(data?.masterTeamUuid?.trim() ? { masterTeamUuid: data.masterTeamUuid.trim() } : {}),
  };
  args.cache.set(uuid, resolved);
  return resolved;
}

async function resolveCompetitionName(args: {
  sams: CompetitionMatchSams;
  competitionUuid: string;
  cache: Map<string, string>;
  sleep: (ms: number) => Promise<void>;
}): Promise<string | undefined> {
  const cached = args.cache.get(args.competitionUuid);
  if (cached) {
    return cached;
  }
  const { data } = await args.sams.getCompetitionByUuid({
    path: { uuid: args.competitionUuid },
  });
  await args.sleep(200);
  const name = data?.name?.trim();
  if (name) {
    args.cache.set(args.competitionUuid, name);
  }
  return name;
}
