import { describe, expect, it } from "vite-plus/test";
import { createEventEnvelope, SamsEventType } from "../events/schemas";
import { assembleClubsSyncPublishBatch } from "./clubs-sync-publish";

describe("assembleClubsSyncPublishBatch", () => {
  it("still publishes club events when ranking preparation throws", async () => {
    const warnings: string[] = [];
    const clubEvent = createEventEnvelope({
      type: SamsEventType.clubUpdated,
      sourceSyncId: "sync-1",
      payload: {
        uuid: "club-1",
        name: "Example",
        slug: "example",
        logoUrl: null,
      },
    });

    const batch = await assembleClubsSyncPublishBatch({
      clubEvents: [clubEvent],
      buildRankingPublishItems: async () => {
        throw new Error("teams listAll failed");
      },
      warn: (message) => {
        warnings.push(message);
      },
    });

    expect(warnings).toHaveLength(1);
    expect(batch).toHaveLength(1);
    expect(batch[0]?.event.type).toBe(SamsEventType.clubUpdated);
  });
});
