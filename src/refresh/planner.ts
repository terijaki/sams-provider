import {
  addMinutes,
  diffMinutes,
  isInvalidDate,
  parseBerlinMatchWallClock,
  parseIsoInstant,
} from "../date/wall-clock";
import type { MatchRefreshPolicy } from "../config/schema";

const UNKNOWN_SCHEDULED_START = "Invalid Date";

export const MatchRefreshState = {
  scheduledFuture: "scheduled-future",
  preMatchWindow: "pre-match-window",
  activeWindow: "active-window",
  sequentialWindow: "sequential-window",
  recentlyFinished: "recently-finished",
  settled: "settled",
} as const;

export type MatchRefreshStateName =
  (typeof MatchRefreshState)[keyof typeof MatchRefreshState];

export type MatchSeriesKind = "league" | "competition";

export type PlannedMatch = {
  uuid: string;
  date: string | null;
  time: string | null;
  series: MatchSeriesKind;
  /** League UUID for league matches; null for competition matches. */
  leagueUuid: string | null;
  /** Competition UUID for cup/tournament matches; null for league matches. */
  competitionUuid: string | null;
  competitionName?: string | null;
  locationUuid?: string | null;
  hasResult: boolean;
  sportsclubUuids: string[];
};

export type MatchBlock = {
  id: string;
  series: MatchSeriesKind;
  /** Series UUID used for block grouping (league or competition). */
  seriesUuid: string;
  /** League UUID when `series` is `league`; undefined for competition blocks. */
  leagueUuid?: string;
  competitionUuid?: string;
  competitionName?: string;
  date: string;
  venueKey: string;
  scheduledStart: string;
  matchUuids: string[];
  sportsclubUuids: string[];
  allHaveResults: boolean;
};

export type RefreshDecision = {
  matchBlockId: string;
  series: MatchSeriesKind;
  seriesUuid: string;
  /** Present for league blocks (ranking refresh key). */
  leagueUuid?: string;
  state: MatchRefreshStateName;
  shouldRefreshMatches: boolean;
  shouldRefreshRankings: boolean;
  pollIntervalMinutes: number | null;
  nextRefreshAfter: string | null;
};

function matchKickoffKey(match: PlannedMatch): {
  idPart: string;
  scheduledStart: string;
} {
  const time = match.time;
  if (time == null || time === "") {
    return {
      idPart: `__no-time__:${match.uuid}`,
      scheduledStart: UNKNOWN_SCHEDULED_START,
    };
  }
  const parsed = parseBerlinMatchWallClock(match.date ?? "", time);
  if (isInvalidDate(parsed)) {
    return {
      idPart: `__no-time__:${match.uuid}`,
      scheduledStart: UNKNOWN_SCHEDULED_START,
    };
  }
  const iso = parsed.toISOString();
  return { idPart: iso, scheduledStart: iso };
}

type DatedMatch = PlannedMatch & { date: string; seriesUuid: string };

function seriesUuidFor(match: PlannedMatch): string | null {
  if (match.series === "competition") {
    return match.competitionUuid;
  }
  return match.leagueUuid;
}

function asDatedMatch(match: PlannedMatch): DatedMatch | null {
  const seriesUuid = seriesUuidFor(match);
  if (!match.date || !seriesUuid) {
    return null;
  }
  return { ...match, date: match.date, seriesUuid };
}

export function buildMatchBlocks(matches: PlannedMatch[]): MatchBlock[] {
  const groups = new Map<
    string,
    { matches: DatedMatch[]; scheduledStart: string }
  >();
  for (const match of matches) {
    const dated = asDatedMatch(match);
    if (!dated) {
      continue;
    }
    const venueKey = dated.locationUuid ?? "unknown";
    const kickoff = matchKickoffKey(dated);
    const id = matchBlockId({
      seriesUuid: dated.seriesUuid,
      date: dated.date,
      venueKey,
      scheduledStart: kickoff.idPart,
    });
    const existing = groups.get(id);
    if (existing) {
      existing.matches.push(dated);
    } else {
      groups.set(id, {
        matches: [dated],
        scheduledStart: kickoff.scheduledStart,
      });
    }
  }

  const blocks: MatchBlock[] = [];
  for (const [id, grouped] of groups) {
    const first = grouped.matches[0];
    if (!first) {
      continue;
    }
    const sportsclubUuids = [
      ...new Set(grouped.matches.flatMap((match) => match.sportsclubUuids)),
    ].sort();
    const competitionName =
      first.series === "competition"
        ? (grouped.matches.find((match) => match.competitionName)
            ?.competitionName ?? undefined)
        : undefined;
    blocks.push({
      id,
      series: first.series,
      seriesUuid: first.seriesUuid,
      ...(first.series === "league" ? { leagueUuid: first.seriesUuid } : {}),
      ...(first.series === "competition"
        ? { competitionUuid: first.seriesUuid }
        : {}),
      ...(competitionName ? { competitionName } : {}),
      date: first.date,
      venueKey: first.locationUuid ?? "unknown",
      scheduledStart: grouped.scheduledStart,
      matchUuids: grouped.matches.map((match) => match.uuid),
      sportsclubUuids,
      allHaveResults: grouped.matches.every((match) => match.hasResult),
    });
  }
  return blocks;
}

export function matchBlockId(input: {
  seriesUuid: string;
  date: string;
  venueKey: string;
  scheduledStart: string;
}): string {
  return [
    input.seriesUuid,
    input.date,
    input.venueKey,
    input.scheduledStart,
  ].join("|");
}

export function planMatchRefresh(args: {
  blocks: MatchBlock[];
  now?: Date;
  policy: MatchRefreshPolicy;
}): RefreshDecision[] {
  const now = args.now ?? new Date();
  const decisions: RefreshDecision[] = [];
  for (const block of args.blocks) {
    decisions.push(decideBlock({ block, now, policy: args.policy }));
  }
  return decisions;
}

export function dueRefreshDecisions(
  decisions: RefreshDecision[],
): RefreshDecision[] {
  return decisions.filter(
    (decision) =>
      decision.shouldRefreshMatches || decision.shouldRefreshRankings,
  );
}

/** One representative ranking-due decision per league (competition blocks never rank). */
export function rankingDueLeagueDecisions(
  decisions: RefreshDecision[],
  preferMatchBlockIds: ReadonlySet<string> = new Set(),
): RefreshDecision[] {
  const byLeague = new Map<string, RefreshDecision>();
  for (const decision of decisions) {
    if (!decision.shouldRefreshRankings || !decision.leagueUuid) {
      continue;
    }
    const existing = byLeague.get(decision.leagueUuid);
    if (!existing) {
      byLeague.set(decision.leagueUuid, decision);
      continue;
    }
    const decisionPreferred = preferMatchBlockIds.has(decision.matchBlockId);
    const existingPreferred = preferMatchBlockIds.has(existing.matchBlockId);
    if (decisionPreferred && !existingPreferred) {
      byLeague.set(decision.leagueUuid, decision);
    }
  }
  return [...byLeague.values()];
}

function decideBlock(args: {
  block: MatchBlock;
  now: Date;
  policy: MatchRefreshPolicy;
}): RefreshDecision {
  const start = parseIsoInstant(args.block.scheduledStart);
  if (isInvalidDate(start)) {
    return {
      matchBlockId: args.block.id,
      series: args.block.series,
      seriesUuid: args.block.seriesUuid,
      ...(args.block.leagueUuid ? { leagueUuid: args.block.leagueUuid } : {}),
      state: MatchRefreshState.scheduledFuture,
      shouldRefreshMatches: false,
      shouldRefreshRankings: false,
      pollIntervalMinutes: null,
      nextRefreshAfter: null,
    };
  }
  const hoursUntilStart = diffMinutes(start, args.now) / 60;
  const hoursAfterStart = diffMinutes(args.now, start) / 60;
  const sequential = args.block.matchUuids.length > 1;
  const activeUntil = args.policy.activeWindowHoursAfterStart;

  let state: MatchRefreshStateName = MatchRefreshState.scheduledFuture;
  let pollIntervalMinutes: number | null = null;

  if (hoursUntilStart > 24) {
    state = MatchRefreshState.scheduledFuture;
    pollIntervalMinutes = null;
  } else if (hoursUntilStart > args.policy.preMatchHours) {
    state = MatchRefreshState.preMatchWindow;
    pollIntervalMinutes = args.policy.pollMinutes.preMatch;
  } else if (hoursUntilStart > 0) {
    state = sequential
      ? MatchRefreshState.sequentialWindow
      : MatchRefreshState.activeWindow;
    pollIntervalMinutes = args.policy.pollMinutes.approaching;
  } else if (hoursAfterStart <= activeUntil && !args.block.allHaveResults) {
    state = sequential
      ? MatchRefreshState.sequentialWindow
      : MatchRefreshState.activeWindow;
    pollIntervalMinutes = args.policy.pollMinutes.active;
  } else if (
    args.block.allHaveResults &&
    hoursAfterStart * 60 <= args.policy.recentlyFinishedMinutes
  ) {
    state = MatchRefreshState.recentlyFinished;
    pollIntervalMinutes = args.policy.pollMinutes.recentlyFinished;
  } else if (
    args.block.allHaveResults &&
    hoursAfterStart * 60 <= args.policy.settledAfterMinutes
  ) {
    state = MatchRefreshState.recentlyFinished;
    pollIntervalMinutes = args.policy.pollMinutes.completedBackoff;
  } else if (args.block.allHaveResults) {
    state = MatchRefreshState.settled;
    pollIntervalMinutes = null;
  } else if (hoursAfterStart > activeUntil) {
    state = MatchRefreshState.settled;
    pollIntervalMinutes = null;
  }

  const shouldRefreshMatches = pollIntervalMinutes !== null;
  const shouldRefreshRankings =
    args.block.series === "league" &&
    shouldRefreshMatches &&
    (state === MatchRefreshState.activeWindow ||
      state === MatchRefreshState.sequentialWindow ||
      state === MatchRefreshState.recentlyFinished);

  return {
    matchBlockId: args.block.id,
    series: args.block.series,
    seriesUuid: args.block.seriesUuid,
    ...(args.block.leagueUuid ? { leagueUuid: args.block.leagueUuid } : {}),
    state,
    shouldRefreshMatches,
    shouldRefreshRankings,
    pollIntervalMinutes,
    nextRefreshAfter: pollIntervalMinutes
      ? addMinutes(args.now, pollIntervalMinutes).toISOString()
      : null,
  };
}
