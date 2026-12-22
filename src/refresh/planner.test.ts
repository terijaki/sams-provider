import { describe, expect, it } from "bun:test";
import { DEFAULT_MATCH_REFRESH_POLICY } from "../config/schema";
import {
  buildMatchBlocks,
  MatchRefreshState,
  planMatchRefresh,
  rankingDueLeagueDecisions,
  type PlannedMatch,
} from "./planner";

const baseMatch: PlannedMatch = {
  uuid: "m1",
  date: "2026-08-27",
  time: "14:00",
  series: "league",
  leagueUuid: "league-1",
  competitionUuid: null,
  locationUuid: "venue-1",
  hasResult: false,
  sportsclubUuids: ["club-1"],
};

describe("match refresh planner", () => {
  it("groups sequential matches that share league, date, venue, and start time", () => {
    const blocks = buildMatchBlocks([
      baseMatch,
      { ...baseMatch, uuid: "m2" },
      { ...baseMatch, uuid: "m3", time: "16:00" },
    ]);
    expect(blocks).toHaveLength(2);
    const sequential = blocks.find((block) => block.matchUuids.includes("m1"));
    expect(sequential?.matchUuids).toEqual(["m1", "m2"]);
  });

  it("keeps unparseable date/time matches as unpollable blocks without throwing", () => {
    const blocks = buildMatchBlocks([{ ...baseMatch, date: "not-a-date" }]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.scheduledStart).toBe("Invalid Date");
    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T14:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.shouldRefreshMatches).toBe(false);
  });

  it("groups the same Berlin kickoff when time strings differ", () => {
    const blocks = buildMatchBlocks([
      baseMatch,
      { ...baseMatch, uuid: "m2", time: "14:00:00" },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.matchUuids).toEqual(["m1", "m2"]);
  });

  it("does not invent midnight for a missing time", () => {
    const blocks = buildMatchBlocks([{ ...baseMatch, time: null }]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.scheduledStart).toBe("Invalid Date");
    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T14:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.shouldRefreshMatches).toBe(false);
  });

  it("does not throw when scheduled start is unparseable and leaves the block unpollable", () => {
    const blocks = [
      {
        id: "bad|2026-08-27|venue|14:00",
        series: "league" as const,
        seriesUuid: "league-1",
        leagueUuid: "league-1",
        date: "2026-08-27",
        venueKey: "venue-1",
        scheduledStart: "Invalid Date",
        matchUuids: ["m1"],
        sportsclubUuids: ["club-1"],
        allHaveResults: false,
      },
    ];
    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T14:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.state).toBe(MatchRefreshState.scheduledFuture);
    expect(decision?.shouldRefreshMatches).toBe(false);
  });

  it("does not poll frequently when the match is more than 24h away", () => {
    const blocks = buildMatchBlocks([baseMatch]);
    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-25T12:00:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.state).toBe(MatchRefreshState.scheduledFuture);
    expect(decision?.shouldRefreshMatches).toBe(false);
  });

  it("polls the sequential window until all results exist", () => {
    const blocks = buildMatchBlocks([baseMatch, { ...baseMatch, uuid: "m2" }]);
    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T14:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.state).toBe(MatchRefreshState.sequentialWindow);
    expect(decision?.shouldRefreshMatches).toBe(true);
    expect(decision?.shouldRefreshRankings).toBe(true);
  });

  it("settles after the correction window when all results are present", () => {
    const blocks = buildMatchBlocks([
      { ...baseMatch, hasResult: true },
      { ...baseMatch, uuid: "m2", hasResult: true },
    ]);
    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T18:00:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.state).toBe(MatchRefreshState.settled);
    expect(decision?.shouldRefreshMatches).toBe(false);
  });

  it("uses Berlin-local start when deciding pre-match polling (15.03.2026 19:30)", () => {
    const blocks = buildMatchBlocks([
      {
        ...baseMatch,
        date: "2026-03-15",
        time: "19:30",
      },
    ]);
    expect(blocks[0]?.scheduledStart).toBe("2026-03-15T18:30:00.000Z");

    const oneHourBeforeStart = planMatchRefresh({
      blocks,
      now: new Date("2026-03-15T17:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(oneHourBeforeStart[0]?.state).toBe(MatchRefreshState.activeWindow);
    expect(oneHourBeforeStart[0]?.shouldRefreshMatches).toBe(true);

    const threeHoursBeforeStart = planMatchRefresh({
      blocks,
      now: new Date("2026-03-15T15:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(threeHoursBeforeStart[0]?.state).toBe(
      MatchRefreshState.preMatchWindow,
    );
  });

  it("dedupes ranking-due decisions per league and prefers selected blocks", () => {
    const blocks = buildMatchBlocks([
      baseMatch,
      {
        ...baseMatch,
        uuid: "m2",
        locationUuid: "venue-2",
        sportsclubUuids: ["club-9"],
      },
    ]);
    const decisions = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T14:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    const preferred = new Set(
      blocks
        .filter((block) => block.sportsclubUuids.includes("club-1"))
        .map((block) => block.id),
    );
    const rankingDecisions = rankingDueLeagueDecisions(decisions, preferred);
    expect(rankingDecisions).toHaveLength(1);
    expect(preferred.has(rankingDecisions[0]?.matchBlockId ?? "")).toBe(true);
  });

  it("includes competition matches in refresh windows without ranking polls", () => {
    const cupMatch: PlannedMatch = {
      uuid: "cup-1",
      date: "2026-08-27",
      time: "14:00",
      series: "competition",
      leagueUuid: null,
      competitionUuid: "competition-1",
      competitionName: "Pokal",
      locationUuid: "venue-1",
      hasResult: false,
      sportsclubUuids: ["club-1"],
    };
    const blocks = buildMatchBlocks([cupMatch]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.series).toBe("competition");
    expect(blocks[0]?.competitionUuid).toBe("competition-1");
    expect(blocks[0]?.leagueUuid).toBeUndefined();

    const [decision] = planMatchRefresh({
      blocks,
      now: new Date("2026-08-27T14:30:00.000Z"),
      policy: DEFAULT_MATCH_REFRESH_POLICY,
    });
    expect(decision?.shouldRefreshMatches).toBe(true);
    expect(decision?.shouldRefreshRankings).toBe(false);
    expect(decision?.series).toBe("competition");
  });
});
