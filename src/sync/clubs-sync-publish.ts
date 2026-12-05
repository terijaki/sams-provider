import { asPublishBatchItem, type PublishBatchItem } from "../events/publisher";
import type { SamsEvent } from "../events/schemas";

export async function assembleClubsSyncPublishBatch(args: {
  clubEvents: SamsEvent[];
  buildRankingPublishItems: () => Promise<PublishBatchItem[]>;
  warn: (message: string) => void;
}): Promise<PublishBatchItem[]> {
  const clubItems = args.clubEvents.map((event) => asPublishBatchItem(event));
  try {
    const rankingItems = await args.buildRankingPublishItems();
    return [...clubItems, ...rankingItems];
  } catch {
    args.warn(
      "League ranking re-emit after logo change failed; publishing club events without ranking updates",
    );
    return clubItems;
  }
}
