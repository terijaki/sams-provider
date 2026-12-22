/**
 * This oracle owns the match-refresh planner's promises for grouping matches
 * into blocks and deciding when to poll matches and rankings. It checks
 * `buildMatchBlocks`, `planMatchRefresh`, `dueRefreshDecisions`, and
 * `rankingDueLeagueDecisions` in `src/refresh/planner.ts`.
 *
 * ```ts
 * buildMatchBlocks([{ time: "14:00" }, { time: "14:00:00" }, ...same league/date/venue])
 *   // → one block (same Berlin kickoff)
 * buildMatchBlocks([{ time: null }]) // → a block exists; no throw; adaptive poll stays off
 * planMatchRefresh({ blocks, now > 24h before start, policy }) // → no match or ranking poll
 * planMatchRefresh({ blocks, now inside policy windows, policy })
 *   // → poll intervals and ranking flags follow the windows (pre-match: matches only)
 * planMatchRefresh({ blocks, now after active window, unfinished }) // → settled, no poll
 * rankingDueLeagueDecisions(decisions, prefer) // → one decision per ranking-due league
 * ```
 *
 * Why do `14:00` and `14:00:00` look like two starts in a careless reading of
 * the block id? The id used to key on the raw time string, so sequential
 * grouping and refresh split on spelling while the Berlin instant was the same.
 *
 * Three parts carry the design. The kickoff is the Berlin wall-clock instant
 * of a match's listed date and time. The window is how far `now` sits from that
 * kickoff under the refresh policy. The ranking pick is one due block per league
 * when several blocks want rankings.
 *
 * Laws. For every set of matches that share league, date, venue, and the same
 * Berlin kickoff instant, they form one block, even when the listed time strings
 * differ (Owner decision, 2026-12-14: same group)
 * (kickoff group). For every match with a missing or unusable time, building
 * blocks does not throw, the match still appears in a block, and adaptive
 * refresh does not poll that block (Owner decision,
 * 2026-12-14: keep the match, no fake kickoff, no adaptive poll) (unknown time).
 * For every block, `now`, and default policy, the refresh decision follows the
 * windows: no poll more than 24h before kickoff; pre-match / approaching /
 * active / sequential / recently-finished / settled with the documented poll
 * minutes and ranking flags; after the active window, polling stops even when
 * results are still missing (Owner decision,
 * 2026-12-14: stop; weekly snapshot is the backstop) (refresh windows). For
 * every set of ranking-due decisions, `rankingDueLeagueDecisions` returns one
 * per league and prefers a selected block id when asked (ranking pick).
 *
 * How the oracle knows. A history is a small set of planned matches (time
 * spelling variants, venues, results), a `now` offset from a reference kickoff,
 * and an optional preferred block. The model groups by Berlin instant (or an
 * unknown-time key), predicts each decision from the policy windows, and
 * predicts the ranking pick. The driver calls the real planner and records
 * partitions, decisions, throws, and ranking picks. The check compares those
 * observations to the model at each checkpoint.
 *
 * Limits: the default match-refresh policy only; association-wide refresh and
 * snapshot mode live outside this file; Berlin conversion for the model is
 * written with `Intl` here and does not import production date helpers.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  DEFAULT_MATCH_REFRESH_POLICY,
  type MatchRefreshPolicy,
} from "../config/schema";
import {
  buildMatchBlocks,
  dueRefreshDecisions,
  MatchRefreshState,
  planMatchRefresh,
  rankingDueLeagueDecisions,
  type MatchRefreshStateName,
  type PlannedMatch,
  type RefreshDecision,
} from "./planner";

const POLICY: MatchRefreshPolicy = DEFAULT_MATCH_REFRESH_POLICY;
const DATE = "2026-08-27";
/** 14:00 Europe/Berlin on DATE (CEST) as UTC ms. */
const REF_START_UTC_MS = Date.parse("2026-08-27T12:00:00.000Z");

type TimeSpelling = "hm" | "hmPad" | "hms" | "null" | "empty" | "invalid";
type VenueKind = "v1" | "v2" | "none";

type MatchH = {
  uuid: string;
  league: "L1" | "L2" | null;
  spelling: TimeSpelling;
  hour: number;
  minute: number;
  venue: VenueKind;
  hasResult: boolean;
  club: string;
  /** When true, the planned match has no date (dropped from blocks). */
  omitDate: boolean;
};

const MATCH_IDS = ["m0", "m1", "m2", "m3"] as const;

type History = {
  matches: MatchH[];
  /** Minutes relative to REF_START_UTC_MS (negative = before kickoff). */
  nowOffsetMinutes: number;
  /** Index into `matches` to prefer for ranking, or -1 for none. */
  preferIndex: number;
  /** When true with preferIndex >= 0, every block id is preferred (tests both-has). */
  preferAll: boolean;
};

type BlockExpected = {
  matchUuids: string[];
  leagueUuid: string;
  date: string;
  venueKey: string;
  sportsclubUuids: string[];
  scheduledStart: string;
  allHaveResults: boolean;
  timeKnown: boolean;
  state: MatchRefreshStateName;
  shouldRefreshMatches: boolean;
  shouldRefreshRankings: boolean;
  pollIntervalMinutes: number | null;
  nextRefreshAfter: string | null;
};

type Expected = {
  threw: boolean;
  blocks: BlockExpected[];
  dueCount: number;
  rankingPickUuids: string[][];
};

// ---------- model: Berlin instant (independent of production) ----------

const BERLIN = "Europe/Berlin";
const berlinParts = new Intl.DateTimeFormat("en-US", {
  timeZone: BERLIN,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function berlinOffsetMs(utcMs: number): number {
  const parts = berlinParts.formatToParts(new Date(utcMs));
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  const berlinAsUtc = Date.UTC(
    read("year"),
    read("month") - 1,
    read("day"),
    read("hour"),
    read("minute"),
    read("second"),
  );
  return berlinAsUtc - utcMs;
}

function modelBerlinUtcMs(
  date: string,
  hours: number,
  minutes: number,
  seconds: number,
): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) {
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return null;
  }
  const naive = Date.UTC(year, month - 1, day, hours, minutes, seconds, 0);
  let guess = naive - berlinOffsetMs(naive);
  guess = naive - berlinOffsetMs(guess);
  return guess;
}

function truncDiffMinutes(laterMs: number, earlierMs: number): number {
  const minutes = (laterMs - earlierMs) / 60_000;
  if (Number.isNaN(minutes)) {
    return Number.NaN;
  }
  if (minutes === 0) {
    return 0;
  }
  return Math.trunc(minutes);
}

function venueKeyOf(venue: VenueKind): string {
  if (venue === "v1") {
    return "venue-1";
  }
  if (venue === "v2") {
    return "venue-2";
  }
  return "unknown";
}

function renderTime(
  spelling: TimeSpelling,
  hour: number,
  minute: number,
): string | null {
  if (spelling === "null") {
    return null;
  }
  if (spelling === "empty") {
    return "";
  }
  if (spelling === "invalid") {
    return "not-a-time";
  }
  const mm = String(minute).padStart(2, "0");
  if (spelling === "hm") {
    return `${hour}:${mm}`;
  }
  if (spelling === "hmPad") {
    return `${String(hour).padStart(2, "0")}:${mm}`;
  }
  return `${String(hour).padStart(2, "0")}:${mm}:00`;
}

function timeKnown(spelling: TimeSpelling): boolean {
  return spelling === "hm" || spelling === "hmPad" || spelling === "hms";
}

function kickoffKey(match: MatchH): string {
  if (!timeKnown(match.spelling)) {
    return `__no-time__:${match.uuid}`;
  }
  const ms = modelBerlinUtcMs(DATE, match.hour, match.minute, 0);
  return ms === null ? `__no-time__:${match.uuid}` : `t:${ms}`;
}

function decideWindows(
  startMs: number | null,
  nowMs: number,
  sequential: boolean,
  allHaveResults: boolean,
): Pick<
  BlockExpected,
  | "state"
  | "shouldRefreshMatches"
  | "shouldRefreshRankings"
  | "pollIntervalMinutes"
> {
  if (startMs === null) {
    return {
      state: MatchRefreshState.scheduledFuture,
      shouldRefreshMatches: false,
      shouldRefreshRankings: false,
      pollIntervalMinutes: null,
    };
  }
  const hoursUntilStart = truncDiffMinutes(startMs, nowMs) / 60;
  const hoursAfterStart = truncDiffMinutes(nowMs, startMs) / 60;
  const activeUntil = POLICY.activeWindowHoursAfterStart;

  let state: MatchRefreshStateName = MatchRefreshState.scheduledFuture;
  let pollIntervalMinutes: number | null = null;

  if (Number.isNaN(hoursUntilStart) || Number.isNaN(hoursAfterStart)) {
    return {
      state: MatchRefreshState.scheduledFuture,
      shouldRefreshMatches: false,
      shouldRefreshRankings: false,
      pollIntervalMinutes: null,
    };
  }

  if (hoursUntilStart > 24) {
    state = MatchRefreshState.scheduledFuture;
    pollIntervalMinutes = null;
  } else if (hoursUntilStart > POLICY.preMatchHours) {
    state = MatchRefreshState.preMatchWindow;
    pollIntervalMinutes = POLICY.pollMinutes.preMatch;
  } else if (hoursUntilStart > 0) {
    state = sequential
      ? MatchRefreshState.sequentialWindow
      : MatchRefreshState.activeWindow;
    pollIntervalMinutes = POLICY.pollMinutes.approaching;
  } else if (hoursAfterStart <= activeUntil && !allHaveResults) {
    state = sequential
      ? MatchRefreshState.sequentialWindow
      : MatchRefreshState.activeWindow;
    pollIntervalMinutes = POLICY.pollMinutes.active;
  } else if (
    allHaveResults &&
    hoursAfterStart * 60 <= POLICY.recentlyFinishedMinutes
  ) {
    state = MatchRefreshState.recentlyFinished;
    pollIntervalMinutes = POLICY.pollMinutes.recentlyFinished;
  } else if (
    allHaveResults &&
    hoursAfterStart * 60 <= POLICY.settledAfterMinutes
  ) {
    state = MatchRefreshState.recentlyFinished;
    pollIntervalMinutes = POLICY.pollMinutes.completedBackoff;
  } else if (allHaveResults) {
    state = MatchRefreshState.settled;
    pollIntervalMinutes = null;
  } else if (hoursAfterStart > activeUntil) {
    state = MatchRefreshState.settled;
    pollIntervalMinutes = null;
  }

  const shouldRefreshMatches = pollIntervalMinutes !== null;
  const shouldRefreshRankings =
    shouldRefreshMatches &&
    (state === MatchRefreshState.activeWindow ||
      state === MatchRefreshState.sequentialWindow ||
      state === MatchRefreshState.recentlyFinished);

  return {
    state,
    shouldRefreshMatches,
    shouldRefreshRankings,
    pollIntervalMinutes,
  };
}

function modelExpected(plan: History): Expected {
  const groups = new Map<string, MatchH[]>();
  for (const match of plan.matches) {
    if (match.omitDate || !match.league) {
      continue;
    }
    const key = [
      match.league,
      DATE,
      venueKeyOf(match.venue),
      kickoffKey(match),
    ].join("|");
    const list = groups.get(key) ?? [];
    list.push(match);
    groups.set(key, list);
  }

  const nowMs = REF_START_UTC_MS + plan.nowOffsetMinutes * 60_000;
  const blocks: BlockExpected[] = [];

  for (const grouped of groups.values()) {
    const first = grouped[0];
    if (!first || !first.league) {
      continue;
    }
    const known = grouped.every((m) => timeKnown(m.spelling));
    const startMs = known
      ? modelBerlinUtcMs(DATE, first.hour, first.minute, 0)
      : null;
    const allHaveResults = grouped.every((m) => m.hasResult);
    const sequential = grouped.length > 1;
    const windows = decideWindows(startMs, nowMs, sequential, allHaveResults);
    const nextRefreshAfter =
      windows.pollIntervalMinutes === null
        ? null
        : new Date(nowMs + windows.pollIntervalMinutes * 60_000).toISOString();
    const sportsclubUuids = [...new Set(grouped.map((m) => m.club))].sort();
    blocks.push({
      matchUuids: grouped.map((m) => m.uuid).sort(),
      leagueUuid: first.league === "L1" ? "league-1" : "league-2",
      date: DATE,
      venueKey: venueKeyOf(first.venue),
      sportsclubUuids,
      scheduledStart:
        startMs === null ? "Invalid Date" : new Date(startMs).toISOString(),
      allHaveResults,
      timeKnown: known,
      nextRefreshAfter,
      ...windows,
    });
  }

  const blocksInBuildOrder = [...blocks];
  blocks.sort((a, b) =>
    a.matchUuids.join(",").localeCompare(b.matchUuids.join(",")),
  );

  const dueCount = blocks.filter(
    (b) => b.shouldRefreshMatches || b.shouldRefreshRankings,
  ).length;

  const rankingCandidates = blocksInBuildOrder.filter(
    (b) => b.shouldRefreshRankings,
  );
  const byLeague = new Map<string, BlockExpected>();
  const preferUuid =
    plan.preferIndex >= 0 && plan.preferIndex < plan.matches.length
      ? plan.matches[plan.preferIndex]?.uuid
      : undefined;
  for (const block of rankingCandidates) {
    const existing = byLeague.get(block.leagueUuid);
    if (!existing) {
      byLeague.set(block.leagueUuid, block);
      continue;
    }
    if (plan.preferAll) {
      continue;
    }
    if (preferUuid) {
      const preferThis = block.matchUuids.includes(preferUuid);
      const preferExisting = existing.matchUuids.includes(preferUuid);
      if (preferThis && !preferExisting) {
        byLeague.set(block.leagueUuid, block);
      }
    }
  }
  const rankingPickUuids = [...byLeague.values()]
    .map((b) => b.matchUuids)
    .sort((a, b) => a.join(",").localeCompare(b.join(",")));

  return { threw: false, blocks, dueCount, rankingPickUuids };
}

// ---------- driver helpers ----------

function toPlanned(match: MatchH): PlannedMatch {
  return {
    uuid: match.uuid,
    date: match.omitDate ? null : DATE,
    time: renderTime(match.spelling, match.hour, match.minute),
    series: "league",
    leagueUuid:
      match.league === "L1"
        ? "league-1"
        : match.league === "L2"
          ? "league-2"
          : null,
    competitionUuid: null,
    locationUuid: match.venue === "none" ? null : venueKeyOf(match.venue),
    hasResult: match.hasResult,
    sportsclubUuids: [match.club],
  };
}

const KNOWN_STATES = new Set<string>(Object.values(MatchRefreshState));

function partitionKey(matchUuids: string[]): string {
  return [...matchUuids].sort().join(",");
}

function observeBlocks(
  observe: (checkpoint: string, value: unknown) => void,
  blocks: ReturnType<typeof buildMatchBlocks>,
  decisions: RefreshDecision[],
): void {
  const partition = blocks
    .map((block, index) => {
      const decision = decisions[index];
      const startMs = Date.parse(block.scheduledStart);
      const timeKnownBlock =
        block.scheduledStart !== "Invalid Date" && !Number.isNaN(startMs);
      return {
        matchUuids: [...block.matchUuids].sort(),
        leagueUuid: block.leagueUuid,
        date: block.date,
        venueKey: block.venueKey,
        sportsclubUuids: [...block.sportsclubUuids].sort(),
        scheduledStart: block.scheduledStart,
        allHaveResults: block.allHaveResults,
        timeKnown: timeKnownBlock,
        state: decision?.state ?? MatchRefreshState.scheduledFuture,
        shouldRefreshMatches: decision?.shouldRefreshMatches ?? false,
        shouldRefreshRankings: decision?.shouldRefreshRankings ?? false,
        pollIntervalMinutes: decision?.pollIntervalMinutes ?? null,
        nextRefreshAfter: decision?.nextRefreshAfter ?? null,
        decisionMatchBlockId: decision?.matchBlockId ?? null,
        decisionLeagueUuid: decision?.leagueUuid ?? null,
        id: block.id,
      };
    })
    .sort((a, b) =>
      partitionKey(a.matchUuids).localeCompare(partitionKey(b.matchUuids)),
    );

  observe("partition", partition);
  observe(
    "decisionFields",
    decisions.map((decision) => ({
      matchBlockId: decision.matchBlockId,
      leagueUuid: decision.leagueUuid,
      state: decision.state,
      shouldRefreshMatches: decision.shouldRefreshMatches,
      shouldRefreshRankings: decision.shouldRefreshRankings,
      pollIntervalMinutes: decision.pollIntervalMinutes,
      nextRefreshAfter: decision.nextRefreshAfter,
    })),
  );
  observe("dueCount", dueRefreshDecisions(decisions).length);
  observe("includedUuids", partition.flatMap((row) => row.matchUuids).sort());

  for (const row of partition) {
    if (KNOWN_STATES.has(row.state)) {
      observe("reach", row.state);
    }
    if (!row.timeKnown) {
      observe("reach", "unknown-time");
    }
    if (row.matchUuids.length > 1 && row.timeKnown) {
      observe("reach", "shared-kickoff");
    }
    if (
      row.state === MatchRefreshState.settled &&
      !row.allHaveResults &&
      row.timeKnown
    ) {
      observe("reach", "unfinished-settled");
    }
  }
}

function drive(
  plan: History,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const planned = plan.matches.map(toPlanned);
  const now = new Date(REF_START_UTC_MS + plan.nowOffsetMinutes * 60_000);

  try {
    const blocks = buildMatchBlocks(planned);
    observe(
      "droppedUuids",
      planned
        .filter(
          (match) =>
            !blocks.some((block) => block.matchUuids.includes(match.uuid)),
        )
        .map((match) => match.uuid)
        .sort(),
    );
    if (planned.some((match) => !match.date || !match.leagueUuid)) {
      observe("reach", "dropped-incomplete");
    }
    const decisions = planMatchRefresh({ blocks, now, policy: POLICY });
    observe("threw", false);
    observeBlocks(observe, blocks, decisions);

    const prefer = new Set<string>();
    const preferUuid =
      plan.preferIndex >= 0 && plan.preferIndex < plan.matches.length
        ? plan.matches[plan.preferIndex]?.uuid
        : undefined;
    if (preferUuid) {
      if (plan.preferAll) {
        for (const block of blocks) {
          prefer.add(block.id);
        }
      } else {
        for (const block of blocks) {
          if (block.matchUuids.includes(preferUuid)) {
            prefer.add(block.id);
          }
        }
      }
    }
    const ranking = rankingDueLeagueDecisions(decisions, prefer);
    const rankingPick = ranking
      .map((d) => {
        const block = blocks.find((b) => b.id === d.matchBlockId);
        return [...(block?.matchUuids ?? [])].sort();
      })
      .sort((a, b) => a.join(",").localeCompare(b.join(",")));
    observe("rankingPick", rankingPick);

    if (ranking.length <= 1 || prefer.size > 0) {
      observe("reach", "ranking-pick");
    }
  } catch (error) {
    observe("threw", true);
    observe("throwName", error instanceof Error ? error.name : "unknown");
    observe(
      "throwMessage",
      error instanceof Error ? error.message : String(error),
    );
    observe("partition", []);
    observe("dueCount", 0);
    observe("rankingPick", []);
    observe("droppedUuids", []);
    observe("includedUuids", []);
    observe("reach", "threw");
  }
}

function check(
  _plan: History,
  observations: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const read = (checkpoint: string): unknown =>
    observations.find((o) => o.checkpoint === checkpoint)?.value;

  const threw = read("threw");
  const throwCmp = differs("threw", "unknown time", threw, expected.threw);
  if (throwCmp) {
    return throwCmp;
  }
  if (expected.threw || threw === true) {
    return pass;
  }

  const partition = read("partition") as BlockExpected[] | undefined;
  const expectedDropped = _plan.matches
    .filter((match) => match.omitDate || match.league === null)
    .map((match) => match.uuid)
    .sort();
  const droppedCmp = differs(
    "droppedUuids",
    "kickoff group",
    read("droppedUuids"),
    expectedDropped,
  );
  if (droppedCmp) {
    return droppedCmp;
  }

  const expectedPartition = expected.blocks.map((b) => ({
    matchUuids: b.matchUuids,
    leagueUuid: b.leagueUuid,
    date: b.date,
    venueKey: b.venueKey,
    sportsclubUuids: b.sportsclubUuids,
    scheduledStart: b.scheduledStart,
    allHaveResults: b.allHaveResults,
    timeKnown: b.timeKnown,
    state: b.state,
    shouldRefreshMatches: b.shouldRefreshMatches,
    shouldRefreshRankings: b.shouldRefreshRankings,
    pollIntervalMinutes: b.pollIntervalMinutes,
    nextRefreshAfter: b.nextRefreshAfter,
    id: [
      b.leagueUuid,
      b.date,
      b.venueKey,
      b.timeKnown ? b.scheduledStart : `__no-time__:${b.matchUuids[0]}`,
    ].join("|"),
  }));

  // Kickoff grouping: same partition of match uuids / venue / league.
  const actualGroups = (partition ?? []).map((b) => ({
    matchUuids: (b as BlockExpected).matchUuids,
    leagueUuid: (b as BlockExpected).leagueUuid,
    venueKey: (b as BlockExpected).venueKey,
    timeKnown: (b as BlockExpected).timeKnown,
    sportsclubUuids: (b as { sportsclubUuids?: string[] }).sportsclubUuids,
    scheduledStart: (b as { scheduledStart?: string }).scheduledStart,
  }));
  const expectedGroups = expectedPartition.map((b) => ({
    matchUuids: b.matchUuids,
    leagueUuid: b.leagueUuid,
    venueKey: b.venueKey,
    timeKnown: b.timeKnown,
    sportsclubUuids: b.sportsclubUuids,
    scheduledStart: b.scheduledStart,
  }));
  const groupCmp = differs(
    "partition",
    "kickoff group",
    actualGroups,
    expectedGroups,
  );
  if (groupCmp) {
    return groupCmp;
  }

  // Block ids must carry league, date, venue, and kickoff key.
  const actualIds = ((partition ?? []) as Array<{ id?: string }>)
    .map((b) => b.id ?? "")
    .sort((a, b) => a.localeCompare(b));
  const expectedIds = expectedPartition
    .map((b) => b.id)
    .sort((a, b) => a.localeCompare(b));
  const idCmp = differs("partition", "kickoff group", actualIds, expectedIds);
  if (idCmp) {
    return idCmp;
  }

  // Unknown time: every unknown block must not poll.
  for (const block of partition ?? []) {
    if (!block.timeKnown) {
      if (block.shouldRefreshMatches || block.shouldRefreshRankings) {
        return {
          kind: "violation",
          checkpoint: "partition",
          difference: "unknown-time block must not poll",
          law: "unknown time",
          values: {
            actual: block,
            expected: { ...block, shouldRefreshMatches: false },
          },
        };
      }
    }
  }

  const windowRows = (partition ?? []).map((row) => {
    const r = row as BlockExpected & { id?: string };
    return {
      matchUuids: r.matchUuids,
      leagueUuid: r.leagueUuid,
      date: r.date,
      venueKey: r.venueKey,
      sportsclubUuids: r.sportsclubUuids,
      scheduledStart: r.scheduledStart,
      allHaveResults: r.allHaveResults,
      timeKnown: r.timeKnown,
      state: r.state,
      shouldRefreshMatches: r.shouldRefreshMatches,
      shouldRefreshRankings: r.shouldRefreshRankings,
      pollIntervalMinutes: r.pollIntervalMinutes,
      nextRefreshAfter: r.nextRefreshAfter,
      id: r.id,
    };
  });
  const windowsCmp = differs(
    "partition",
    "refresh windows",
    windowRows,
    expectedPartition,
  );
  if (windowsCmp) {
    return windowsCmp;
  }

  const expectedDecisions = expected.blocks
    .map((b) => ({
      matchBlockId: b.timeKnown
        ? [b.leagueUuid, b.date, b.venueKey, b.scheduledStart].join("|")
        : [
            b.leagueUuid,
            b.date,
            b.venueKey,
            `__no-time__:${b.matchUuids[0]}`,
          ].join("|"),
      leagueUuid: b.leagueUuid,
      state: b.state,
      shouldRefreshMatches: b.shouldRefreshMatches,
      shouldRefreshRankings: b.shouldRefreshRankings,
      pollIntervalMinutes: b.pollIntervalMinutes,
      nextRefreshAfter: b.nextRefreshAfter,
    }))
    .sort((a, b) => a.matchBlockId.localeCompare(b.matchBlockId));
  const actualDecisions = [
    ...((read("decisionFields") as typeof expectedDecisions) ?? []),
  ].sort((a, b) => a.matchBlockId.localeCompare(b.matchBlockId));
  const decisionCmp = differs(
    "decisionFields",
    "unknown time",
    actualDecisions,
    expectedDecisions,
  );
  if (decisionCmp) {
    return decisionCmp;
  }

  const dueCmp = differs(
    "dueCount",
    "refresh windows",
    read("dueCount"),
    expected.dueCount,
  );
  if (dueCmp) {
    return dueCmp;
  }

  const actualRanking = read("rankingPick") as string[][] | undefined;
  const preferUuid =
    _plan.preferIndex >= 0 && _plan.preferIndex < _plan.matches.length
      ? _plan.matches[_plan.preferIndex]?.uuid
      : undefined;
  if (preferUuid) {
    const rankingCmp = differs(
      "rankingPick",
      "ranking pick",
      actualRanking,
      expected.rankingPickUuids,
    );
    if (rankingCmp) {
      return rankingCmp;
    }
  } else {
    // With no preference, which ranking-due block represents a league is open.
    const expectedLeagues = new Set(
      expected.blocks
        .filter((b) => b.shouldRefreshRankings)
        .map((b) => b.leagueUuid),
    );
    const seen = new Set<string>();
    for (const uuids of actualRanking ?? []) {
      const block = expected.blocks.find(
        (b) => partitionKey(b.matchUuids) === partitionKey(uuids),
      );
      if (!block?.shouldRefreshRankings) {
        return {
          kind: "violation",
          checkpoint: "rankingPick",
          difference: "pick is not a ranking-due block",
          law: "ranking pick",
          values: { actual: uuids, expected: "a ranking-due block" },
        };
      }
      if (seen.has(block.leagueUuid)) {
        return {
          kind: "violation",
          checkpoint: "rankingPick",
          difference: `duplicate ranking pick for ${block.leagueUuid}`,
          law: "ranking pick",
          values: { actual: actualRanking, expected: "one pick per league" },
        };
      }
      seen.add(block.leagueUuid);
    }
    for (const league of expectedLeagues) {
      if (!seen.has(league)) {
        return {
          kind: "violation",
          checkpoint: "rankingPick",
          difference: `missing ranking pick for ${league}`,
          law: "ranking pick",
          values: {
            actual: actualRanking,
            expected: expected.rankingPickUuids,
          },
        };
      }
    }
  }

  return pass;
}

function baseMatch(overrides: Partial<MatchH> & Pick<MatchH, "uuid">): MatchH {
  return {
    league: "L1",
    spelling: "hm",
    hour: 14,
    minute: 0,
    venue: "v1",
    hasResult: false,
    club: "club-1",
    omitDate: false,
    ...overrides,
  };
}

const matchArbitrary: fc.Arbitrary<MatchH> = fc.record({
  uuid: fc.constantFrom(...MATCH_IDS),
  league: fc.constantFrom("L1" as const, "L2" as const, null),
  spelling: fc.constantFrom(
    "hm" as const,
    "hmPad" as const,
    "hms" as const,
    "null" as const,
    "empty" as const,
    "invalid" as const,
  ),
  hour: fc.integer({ min: 8, max: 21 }),
  minute: fc.constantFrom(0, 15, 30, 45),
  venue: fc.constantFrom("v1" as const, "v2" as const, "none" as const),
  hasResult: fc.boolean(),
  club: fc.constantFrom("club-1", "club-2", "club-3"),
  omitDate: fc.boolean(),
});

const historyArbitrary: fc.Arbitrary<History> = fc.record({
  matches: fc.uniqueArray(matchArbitrary, {
    minLength: 1,
    maxLength: 4,
    selector: (match) => match.uuid,
  }),
  nowOffsetMinutes: fc.integer({ min: -30 * 60, max: 12 * 60 }),
  preferIndex: fc.integer({ min: -1, max: 3 }),
  preferAll: fc.boolean(),
});

function calibrationCorrupt(
  trace: ReadonlyArray<Observation>,
): ReadonlyArray<Observation> | undefined {
  return trace.map((o) => {
    if (
      o.checkpoint === "partition" &&
      Array.isArray(o.value) &&
      o.value.length > 0
    ) {
      const copy = structuredClone(o.value) as BlockExpected[];
      const first = copy[0];
      if (first) {
        first.shouldRefreshMatches = !first.shouldRefreshMatches;
      }
      return { ...o, value: copy };
    }
    return o;
  });
}

oracleProperty({
  id: "match-refresh-planner",
  law: {
    statement:
      "For every planned match set and clock offset under the default policy, buildMatchBlocks partitions by Berlin kickoff (not raw time spelling), unknown times stay unpollable without throwing, planMatchRefresh follows the refresh windows including unfinished settle, and rankingDueLeagueDecisions keeps one pick per league.",
    authority:
      "CONTEXT.md match block; docs/sync.md adaptive live window; Owner decision, 2026-12-14: same kickoff group, unknown time option A, stop after live window",
    limits:
      "Default MatchRefreshPolicy only; does not own refresh-matches orchestration or snapshot mode; model Berlin math is independent Intl code in this file.",
  },
  owns: [
    "src/refresh/planner.ts#buildMatchBlocks",
    "src/refresh/planner.ts#planMatchRefresh",
    "src/refresh/planner.ts#dueRefreshDecisions",
    "src/refresh/planner.ts#rankingDueLeagueDecisions",
    "src/refresh/planner.ts#matchBlockId",
  ],
  histories: {
    arbitrary: historyArbitrary,
    runs: 80,
    fixedSeeds: [1, 2, 3],
    states: [
      "shared-kickoff",
      "unknown-time",
      "pre-match-window",
      "active-window",
      "sequential-window",
      "recently-finished",
      "settled",
      "unfinished-settled",
      "ranking-pick",
      "dropped-incomplete",
    ],
    measured: ["scheduled-future", "threw"],
    constructed: [
      {
        name: "same-kickoff-spellings",
        enters: ["shared-kickoff", "sequential-window"],
        build: (): History => ({
          matches: [
            baseMatch({ uuid: "m0", spelling: "hm", hour: 14, minute: 0 }),
            baseMatch({ uuid: "m1", spelling: "hms", hour: 14, minute: 0 }),
          ],
          nowOffsetMinutes: 30,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "null-time-unpollable",
        enters: ["unknown-time"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", spelling: "null" })],
          nowOffsetMinutes: 30,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "empty-time-no-throw",
        enters: ["unknown-time"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", spelling: "empty" })],
          nowOffsetMinutes: 30,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "pre-match",
        enters: ["pre-match-window"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", spelling: "hmPad" })],
          nowOffsetMinutes: -3 * 60,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "sequential-active",
        enters: ["sequential-window", "shared-kickoff"],
        build: (): History => ({
          matches: [
            baseMatch({ uuid: "m0", spelling: "hm" }),
            baseMatch({ uuid: "m1", spelling: "hmPad" }),
          ],
          nowOffsetMinutes: 30,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "unfinished-past-active",
        enters: ["settled", "unfinished-settled"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", hasResult: false })],
          nowOffsetMinutes: 7 * 60 + 5,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "recently-finished",
        enters: ["recently-finished"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", hasResult: true })],
          nowOffsetMinutes: 20,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "ranking-prefer",
        enters: ["ranking-pick", "active-window"],
        build: (): History => ({
          matches: [
            baseMatch({ uuid: "m0", venue: "v1" }),
            baseMatch({ uuid: "m1", venue: "v2", club: "club-2" }),
          ],
          nowOffsetMinutes: 30,
          preferIndex: 1,
          preferAll: false,
        }),
      },
      {
        name: "ranking-prefer-all",
        enters: ["ranking-pick", "active-window"],
        build: (): History => ({
          matches: [
            baseMatch({ uuid: "m0", venue: "v1" }),
            baseMatch({ uuid: "m1", venue: "v2", club: "club-2" }),
          ],
          nowOffsetMinutes: 30,
          preferIndex: 1,
          preferAll: true,
        }),
      },
      {
        name: "drop-missing-date",
        enters: ["dropped-incomplete", "active-window"],
        build: (): History => ({
          matches: [
            baseMatch({ uuid: "m0" }),
            baseMatch({ uuid: "m1", omitDate: true }),
          ],
          nowOffsetMinutes: 30,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "drop-missing-league",
        enters: ["dropped-incomplete", "active-window"],
        build: (): History => ({
          matches: [
            baseMatch({ uuid: "m0" }),
            baseMatch({ uuid: "m1", league: null }),
          ],
          nowOffsetMinutes: 30,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "boundary-24h",
        enters: ["pre-match-window"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0" })],
          nowOffsetMinutes: -24 * 60,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "boundary-prematch-hours",
        enters: ["active-window"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0" })],
          nowOffsetMinutes: -POLICY.preMatchHours * 60,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "boundary-active-until",
        enters: ["active-window"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", hasResult: false })],
          nowOffsetMinutes: POLICY.activeWindowHoursAfterStart * 60,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "boundary-recently-finished",
        enters: ["recently-finished"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", hasResult: true })],
          nowOffsetMinutes: POLICY.recentlyFinishedMinutes,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "boundary-settled-after",
        enters: ["recently-finished"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", hasResult: true })],
          nowOffsetMinutes: POLICY.settledAfterMinutes,
          preferIndex: -1,
          preferAll: false,
        }),
      },
      {
        name: "unfinished-just-past-active",
        enters: ["settled", "unfinished-settled"],
        build: (): History => ({
          matches: [baseMatch({ uuid: "m0", hasResult: false })],
          nowOffsetMinutes: POLICY.activeWindowHoursAfterStart * 60 + 1,
          preferIndex: -1,
          preferAll: false,
        }),
      },
    ],
    fixed: [
      {
        name: "far-future-quiet",
        history: {
          matches: [baseMatch({ uuid: "m0" })],
          nowOffsetMinutes: -30 * 60,
          preferIndex: -1,
          preferAll: false,
        },
        enters: ["scheduled-future"],
      },
    ],
  },
  model: (plan) => modelExpected(plan),
  driver: drive,
  check,
  work: { ratio: 1.05 },
  calibrations: [
    {
      name: "flip-should-refresh",
      law: "refresh windows",
      history: { constructed: "unfinished-past-active" },
      corrupt: calibrationCorrupt,
    },
  ],
});
