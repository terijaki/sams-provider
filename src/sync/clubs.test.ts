import { describe, expect, it } from "vitest";
import { SAMS_ENTITY_TTL_DAYS } from "../config/constants";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import {
  fetchLogoAndKey,
  shouldProbeLogoDetail,
  syncAssociationClubs,
  type AssociationClubsSyncRepos,
  type AssociationClubsSyncSams,
} from "./clubs";
import type { SamsClubInput } from "@lib/db/schemas";

function page<T>(content: T[], last = true) {
  return {
    data: { content, last },
    error: undefined,
    response: { status: 200 },
  };
}

describe("syncAssociationClubs", () => {
  it("preserves stored logos when the list API returns null and emits clubUpdated for registered clubs only", async () => {
    const stored: SamsClubInput[] = [
      {
        sportsclubUuid: "club-1",
        type: "club",
        name: "Example Club",
        nameSlug: "example-club",
        associationUuid: "assoc-1",
        associationName: "Assoc One",
        logoImageLink: "https://sams.example/old.png",
        logoS3Key: "sams-logos/club-1.png",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        source: "sams",
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      },
    ];
    const upserted: Parameters<
      AssociationClubsSyncRepos["clubs"]["upsertMany"]
    >[0] = [];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => stored,
        upsertMany: async (items) => {
          upserted.push(...items);
        },
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => ({ data: undefined, error: undefined }),
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-1",
            name: "Example Club",
            associationUuid: "assoc-1",
            logoImageLink: null,
          },
        ]),
    };

    const uploaded: string[] = [];

    const result = await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-1",
      associationName: "Assoc One",
      registeredClubUuids: new Set(["club-1"]),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async ({ sportsclubUuid }) => {
        uploaded.push(sportsclubUuid);
        return `sams-logos/${sportsclubUuid}.png`;
      },
    });

    expect(result.clubsCount).toBe(1);
    expect(uploaded).toEqual([]);
    expect(upserted[0]?.ttl).toBe(unixTtlFromNow(SAMS_ENTITY_TTL_DAYS));
    expect(upserted[0]?.logoS3Key).toBe("sams-logos/club-1.png");
    expect(
      result.events.some((event) => event.type === "sams.club.updated"),
    ).toBe(false);
  });

  it("indexes new clubs without emitting clubUpdated for non-registered clubs", async () => {
    const upserted: Parameters<
      AssociationClubsSyncRepos["clubs"]["upsertMany"]
    >[0] = [];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => [],
        upsertMany: async (items) => {
          upserted.push(...items);
        },
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => ({
        data: { uuid: "club-2", logoImageLink: "https://sams.example/new.png" },
        error: undefined,
      }),
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-2",
            name: "Other Club",
            associationUuid: "assoc-2",
            logoImageLink: null,
          },
        ]),
    };

    const uploaded: string[] = [];

    const result = await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-2",
      associationName: "Assoc Two",
      registeredClubUuids: new Set(),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async ({ sportsclubUuid }) => {
        uploaded.push(sportsclubUuid);
        return `sams-logos/${sportsclubUuid}.png`;
      },
    });

    expect(upserted[0]?.sportsclubUuid).toBe("club-2");
    expect(uploaded).toEqual(["club-2"]);
    expect(result.events).toEqual([]);
  });

  it("backfills logos for unchanged clubs via getSportsclub and emits clubUpdated when registered", async () => {
    const stored: SamsClubInput[] = [
      {
        sportsclubUuid: "club-3",
        type: "club",
        name: "Logoless Club",
        nameSlug: "logoless-club",
        associationUuid: "assoc-1",
        associationName: "Assoc One",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        source: "sams",
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      },
    ];
    const upserted: Parameters<
      AssociationClubsSyncRepos["clubs"]["upsertMany"]
    >[0] = [];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => stored,
        upsertMany: async (items) => {
          upserted.push(...items);
        },
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    let detailFetches = 0;
    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => {
        detailFetches += 1;
        return {
          data: {
            uuid: "club-3",
            logoImageLink: "https://sams.example/detail.png",
          },
          error: undefined,
        };
      },
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-3",
            name: "Logoless Club",
            associationUuid: "assoc-1",
            logoImageLink: null,
          },
        ]),
    };

    const uploaded: string[] = [];

    const result = await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-1",
      associationName: "Assoc One",
      registeredClubUuids: new Set(["club-3"]),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async ({ sportsclubUuid }) => {
        uploaded.push(sportsclubUuid);
        return `sams-logos/${sportsclubUuid}.png`;
      },
    });

    expect(detailFetches).toBe(1);
    expect(uploaded).toEqual(["club-3"]);
    expect(upserted[0]?.logoS3Key).toBe("sams-logos/club-3.png");
    expect(upserted[0]?.logoDetailCheckedAt).toBeUndefined();
    expect(result.logoChangedClubUuids).toEqual(["club-3"]);
    expect(
      result.events.some((event) => event.type === "sams.club.updated"),
    ).toBe(true);
  });

  it("does not re-upload when an unchanged club already has logoS3Key but the list returns a URL", async () => {
    const stored: SamsClubInput[] = [
      {
        sportsclubUuid: "club-7",
        type: "club",
        name: "Mirrored Club",
        nameSlug: "mirrored-club",
        associationUuid: "assoc-1",
        associationName: "Assoc One",
        logoImageLink: "https://sams.example/stored.png",
        logoS3Key: "sams-logos/club-7.png",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        source: "sams",
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      },
    ];
    const upserted: Parameters<
      AssociationClubsSyncRepos["clubs"]["upsertMany"]
    >[0] = [];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => stored,
        upsertMany: async (items) => {
          upserted.push(...items);
        },
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    let detailFetches = 0;
    const uploaded: string[] = [];
    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => {
        detailFetches += 1;
        return { data: undefined, error: undefined };
      },
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-7",
            name: "Mirrored Club",
            associationUuid: "assoc-1",
            logoImageLink: "https://sams.example/unstable-list-url.png",
          },
        ]),
    };

    await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-1",
      associationName: "Assoc One",
      registeredClubUuids: new Set(),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async ({ sportsclubUuid }) => {
        uploaded.push(sportsclubUuid);
        return `sams-logos/${sportsclubUuid}.webp`;
      },
    });

    expect(detailFetches).toBe(0);
    expect(uploaded).toEqual([]);
    expect(upserted[0]?.logoS3Key).toBe("sams-logos/club-7.png");
    expect(upserted[0]?.logoImageLink).toBe("https://sams.example/stored.png");
  });

  it("does not stamp logoDetailCheckedAt when getSportsclub fails", async () => {
    const stored: SamsClubInput[] = [
      {
        sportsclubUuid: "club-5",
        type: "club",
        name: "Probe Club",
        nameSlug: "probe-club",
        associationUuid: "assoc-1",
        associationName: "Assoc One",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        source: "sams",
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      },
    ];
    const upserted: Parameters<
      AssociationClubsSyncRepos["clubs"]["upsertMany"]
    >[0] = [];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => stored,
        upsertMany: async (items) => {
          upserted.push(...items);
        },
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => ({ data: undefined, error: { status: 503 } }),
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-5",
            name: "Probe Club",
            associationUuid: "assoc-1",
            logoImageLink: null,
          },
        ]),
    };

    await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-1",
      associationName: "Assoc One",
      registeredClubUuids: new Set(),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async () => undefined,
    });

    expect(upserted[0]?.logoDetailCheckedAt).toBeUndefined();
    expect(shouldProbeLogoDetail(undefined)).toBe(true);
  });

  it("stamps logoDetailCheckedAt when detail succeeds with no logo", async () => {
    const stored: SamsClubInput[] = [
      {
        sportsclubUuid: "club-6",
        type: "club",
        name: "Empty Logo Club",
        nameSlug: "empty-logo-club",
        associationUuid: "assoc-1",
        associationName: "Assoc One",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        source: "sams",
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      },
    ];
    const upserted: Parameters<
      AssociationClubsSyncRepos["clubs"]["upsertMany"]
    >[0] = [];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => stored,
        upsertMany: async (items) => {
          upserted.push(...items);
        },
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => ({
        data: { uuid: "club-6", logoImageLink: null },
        error: undefined,
      }),
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-6",
            name: "Empty Logo Club",
            associationUuid: "assoc-1",
            logoImageLink: null,
          },
        ]),
    };

    await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-1",
      associationName: "Assoc One",
      registeredClubUuids: new Set(),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async () => undefined,
    });

    expect(upserted[0]?.logoDetailCheckedAt).toBeDefined();
  });

  it("skips detail fetch when a recent probe found no logo", async () => {
    const stored: SamsClubInput[] = [
      {
        sportsclubUuid: "club-4",
        type: "club",
        name: "Still Logoless",
        nameSlug: "still-logoless",
        associationUuid: "assoc-1",
        associationName: "Assoc One",
        logoDetailCheckedAt: new Date().toISOString(),
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        source: "sams",
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      },
    ];
    const repos: AssociationClubsSyncRepos = {
      clubs: {
        listAll: async () => stored,
        upsertMany: async () => undefined,
      },
      syncMeta: {
        put: async () => undefined,
      },
    };

    let detailFetches = 0;
    const sams: AssociationClubsSyncSams = {
      getSportsclub: async () => {
        detailFetches += 1;
        return {
          data: { uuid: "club-4", logoImageLink: null },
          error: undefined,
        };
      },
      getAllSportsclubs: async () =>
        page([
          {
            uuid: "club-4",
            name: "Still Logoless",
            associationUuid: "assoc-1",
            logoImageLink: null,
          },
        ]),
    };

    await syncAssociationClubs({
      sams,
      repos,
      associationUuid: "assoc-1",
      associationName: "Assoc One",
      registeredClubUuids: new Set(),
      publicLogoBaseUrl: "https://cdn.example",
      sourceSyncId: "sync-1",
      sleep: async () => undefined,
      uploadLogo: async () => undefined,
    });

    expect(detailFetches).toBe(0);
    expect(shouldProbeLogoDetail(stored[0]?.logoDetailCheckedAt)).toBe(false);
  });
});

describe("fetchLogoAndKey", () => {
  it("sniffs JPEG bodies for mislabeled PNG URLs", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(jpeg, {
        status: 200,
        headers: { "content-type": "image/png" },
      });

    try {
      const result = await fetchLogoAndKey({
        sportsclubUuid: "club-jpeg",
        logoUrl: "https://sams.example/BEG_Logo.png",
      });
      expect(result?.contentType).toBe("image/jpeg");
      expect(result?.key).toBe("sams-logos/club-jpeg.jpg");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
