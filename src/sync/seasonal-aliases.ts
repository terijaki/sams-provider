import type { SamsTeamInput } from "@lib/db/schemas";
import type { SamsTeamUpsertInput } from "@lib/db/repositories/sams-teams-repository";

export type SeasonalAlias = {
  uuid: string;
  seasonUuid: string;
  competitionUuid?: string;
};

export type TeamAliasRepos = {
  teams: {
    get(uuid: string): Promise<SamsTeamInput | null>;
    upsert(input: SamsTeamUpsertInput): Promise<SamsTeamInput>;
  };
};

/**
 * Replace aliases for `seasonUuid` on a parent league team, keeping any other seasons
 * briefly until pruned. Returns the updated team, or null when the parent is missing.
 */
export async function upsertSeasonalAliasOnParent(args: {
  repos: TeamAliasRepos;
  parentTeamUuid: string;
  alias: SeasonalAlias;
}): Promise<SamsTeamInput | null> {
  const parent = await args.repos.teams.get(args.parentTeamUuid);
  if (!parent) {
    return null;
  }

  const otherSeasonAliases = (parent.seasonalAliases ?? []).filter(
    (alias) => alias.seasonUuid !== args.alias.seasonUuid,
  );
  const sameSeasonAliases = (parent.seasonalAliases ?? []).filter(
    (alias) =>
      alias.seasonUuid === args.alias.seasonUuid &&
      alias.uuid !== args.alias.uuid,
  );
  const nextAliases = [
    ...otherSeasonAliases,
    ...sameSeasonAliases,
    {
      uuid: args.alias.uuid,
      seasonUuid: args.alias.seasonUuid,
      ...(args.alias.competitionUuid
        ? { competitionUuid: args.alias.competitionUuid }
        : {}),
    },
  ];

  return args.repos.teams.upsert({
    uuid: parent.uuid,
    name: parent.name,
    nameSlug: parent.nameSlug,
    sportsclubUuid: parent.sportsclubUuid,
    associationUuid: parent.associationUuid,
    leagueUuid: parent.leagueUuid,
    leagueName: parent.leagueName,
    ...(parent.leagueHierarchyLevel !== undefined
      ? { leagueHierarchyLevel: parent.leagueHierarchyLevel }
      : {}),
    seasonUuid: parent.seasonUuid,
    seasonName: parent.seasonName,
    seasonalAliases: nextAliases,
    ttl: parent.ttl,
  });
}

/** Keep only aliases for the given season (season rollover cleanup). */
export function aliasesForSeason(
  aliases: SeasonalAlias[] | undefined,
  seasonUuid: string,
): SeasonalAlias[] {
  return (aliases ?? []).filter((alias) => alias.seasonUuid === seasonUuid);
}
