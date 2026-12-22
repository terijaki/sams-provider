import {
  createEventEnvelope,
  SamsEventType,
  snapshotVersion,
  type SamsEvent,
} from "../events/schemas";
import {
  LOGO_DETAIL_PROBE_RETRY_DAYS,
  SAMS_ENTITY_TTL_DAYS,
} from "../config/constants";
import { isoTimestampNow } from "../date/wall-clock";
import {
  logoObjectKey,
  publicLogoUrl,
  resolveClubLogo,
  sniffImageContentType,
} from "../logos/preserve";
import { unixTtlFromNow } from "@lib/db/repository-utils";
import { slugify } from "@utils/slugify";

export type LogoUploader = (args: {
  sportsclubUuid: string;
  logoUrl: string;
}) => Promise<string | undefined>;

type ClubUpsertItem = {
  sportsclubUuid: string;
  name: string;
  nameSlug: string;
  associationUuid?: string;
  associationName?: string;
  logoImageLink?: string;
  logoS3Key?: string;
  logoDetailCheckedAt?: string;
  ttl: number;
};

type ClubListItem = {
  sportsclubUuid: string;
  name: string;
  nameSlug: string;
  associationUuid?: string;
  associationName?: string;
  logoImageLink?: string;
  logoS3Key?: string;
  logoDetailCheckedAt?: string;
};

type SamsPage<T> = {
  data?: { content?: T[]; last?: boolean };
  error?: unknown;
  response?: { status?: number };
};

export type AssociationClubsSyncSams = {
  getAllSportsclubs(args: {
    query: { association: string; page: number; size: number };
  }): Promise<
    SamsPage<{
      uuid?: string;
      name?: string;
      associationUuid?: string | null;
      logoImageLink?: string | null;
    }>
  >;
  getSportsclub(args: { path: { uuid: string } }): Promise<{
    data?: {
      uuid?: string;
      name?: string;
      logoImageLink?: string | null;
      associationUuid?: string | null;
    };
    error?: unknown;
  }>;
};

export type AssociationClubsSyncRepos = {
  clubs: {
    listAll(): Promise<ClubListItem[]>;
    upsertMany(items: ClubUpsertItem[]): Promise<void>;
  };
  syncMeta: {
    put(input: {
      job: string;
      status: "success" | "failure";
      durationMs: number;
      itemCount?: number;
      errorMessage?: string;
    }): Promise<unknown>;
  };
};

export type SyncAssociationClubsResult = {
  clubsCount: number;
  changedRegisteredClubUuids: string[];
  logoChangedClubUuids: string[];
  events: SamsEvent[];
  durationMs: number;
};

export type ResolvedLogoWithProbe = {
  logoImageLink?: string;
  shouldUpload: boolean;
  existingS3Key?: string;
  detailProbeResult?: "not_attempted" | "failed" | "confirmed_empty";
};

export async function syncAssociationClubs(args: {
  sams: AssociationClubsSyncSams;
  repos: AssociationClubsSyncRepos;
  associationUuid: string;
  associationName: string;
  registeredClubUuids: Set<string>;
  publicLogoBaseUrl: string;
  uploadLogo: LogoUploader;
  sourceSyncId: string;
  sleep?: (ms: number) => Promise<void>;
}): Promise<SyncAssociationClubsResult> {
  const sleep = args.sleep ?? defaultSleep;
  const startedAt = Date.now();
  const existingClubs = await args.repos.clubs.listAll();
  const existingLogoMap = new Map(
    existingClubs.map((club) => [
      club.sportsclubUuid,
      { logoImageLink: club.logoImageLink, logoS3Key: club.logoS3Key },
    ]),
  );

  let currentPage = 0;
  let hasMorePages = true;
  let clubsCount = 0;
  const changedRegisteredClubUuids: string[] = [];
  const logoChangedClubUuids: string[] = [];
  const events: ReturnType<typeof createEventEnvelope>[] = [];

  while (hasMorePages) {
    const { data, error, response } = await args.sams.getAllSportsclubs({
      query: {
        association: args.associationUuid,
        page: currentPage,
        size: 100,
      },
    });
    if (error) {
      throw new Error(
        `Error ${response?.status ?? "unknown"} fetching clubs page ${currentPage}`,
      );
    }

    const pageItems: ClubUpsertItem[] = [];
    for (const club of data?.content ?? []) {
      if (!club.uuid || !club.name) {
        continue;
      }

      const existingRow = existingClubs.find(
        (row) => row.sportsclubUuid === club.uuid,
      );
      const associationUuid = club.associationUuid ?? args.associationUuid;
      const associationName = args.associationName;
      const dataChanged =
        !existingRow ||
        clubDataSnapshot({
          name: club.name,
          associationUuid,
          associationName,
        }) !==
          clubDataSnapshot({
            name: existingRow.name,
            associationUuid: existingRow.associationUuid,
            associationName: existingRow.associationName,
          });

      const existingLogo = existingLogoMap.get(club.uuid);
      let logoImageLink: string | undefined;
      let logoS3Key: string | undefined;
      let logoDetailCheckedAt = existingRow?.logoDetailCheckedAt;

      if (!existingRow) {
        const resolved = await resolveLogoForClub({
          sams: args.sams,
          sportsclubUuid: club.uuid,
          incomingLogoUrl: club.logoImageLink,
          existing: existingLogo,
          fetchDetail: true,
        });
        logoImageLink = resolved.logoImageLink;
        logoS3Key = resolved.existingS3Key;
        if (resolved.shouldUpload && resolved.logoImageLink) {
          const uploaded = await args.uploadLogo({
            sportsclubUuid: club.uuid,
            logoUrl: resolved.logoImageLink,
          });
          if (uploaded) {
            logoS3Key = uploaded;
          }
        }
        logoDetailCheckedAt = undefined;
      } else if (dataChanged) {
        const resolved = await resolveLogoForClub({
          sams: args.sams,
          sportsclubUuid: club.uuid,
          incomingLogoUrl: club.logoImageLink,
          existing: existingLogo,
          fetchDetail: !club.logoImageLink,
        });
        logoImageLink = resolved.logoImageLink;
        logoS3Key = resolved.existingS3Key;
        if (resolved.shouldUpload && resolved.logoImageLink) {
          const uploaded = await args.uploadLogo({
            sportsclubUuid: club.uuid,
            logoUrl: resolved.logoImageLink,
          });
          if (uploaded) {
            logoS3Key = uploaded;
          }
        }
        if (logoImageLink || logoS3Key) {
          logoDetailCheckedAt = undefined;
        }
      } else {
        const missingLogo = await resolveMissingLogoForUnchangedClub({
          sams: args.sams,
          sportsclubUuid: club.uuid,
          listLogoUrl: club.logoImageLink,
          existingLogo,
          logoDetailCheckedAt,
        });
        logoImageLink = missingLogo.logoImageLink;
        logoS3Key = missingLogo.logoS3Key;
        if (missingLogo.shouldUpload && missingLogo.logoImageLink) {
          const uploaded = await args.uploadLogo({
            sportsclubUuid: club.uuid,
            logoUrl: missingLogo.logoImageLink,
          });
          if (uploaded) {
            logoS3Key = uploaded;
          }
        }
        if (missingLogo.logoDetailCheckedAt !== undefined) {
          logoDetailCheckedAt = missingLogo.logoDetailCheckedAt;
        } else if (missingLogo.clearLogoDetailCheckedAt) {
          logoDetailCheckedAt = undefined;
        }
      }

      const item: ClubUpsertItem = {
        sportsclubUuid: club.uuid,
        name: club.name,
        nameSlug: slugify(club.name),
        associationUuid,
        associationName,
        ...(logoImageLink ? { logoImageLink } : {}),
        ...(logoS3Key ? { logoS3Key } : {}),
        ...(logoDetailCheckedAt ? { logoDetailCheckedAt } : {}),
        ttl: unixTtlFromNow(SAMS_ENTITY_TTL_DAYS),
      };
      pageItems.push(item);

      const logoChanged =
        !existingRow ||
        item.logoS3Key !== existingRow.logoS3Key ||
        item.logoImageLink !== existingRow.logoImageLink;
      if (logoChanged) {
        logoChangedClubUuids.push(club.uuid);
      }

      const projectionChanged =
        !existingRow ||
        clubProjectionSnapshot({
          name: item.name,
          associationUuid: item.associationUuid,
          associationName: item.associationName,
          logoS3Key: item.logoS3Key,
          logoImageLink: item.logoImageLink,
        }) !==
          clubProjectionSnapshot({
            name: existingRow.name,
            associationUuid: existingRow.associationUuid,
            associationName: existingRow.associationName,
            logoS3Key: existingRow.logoS3Key,
            logoImageLink: existingRow.logoImageLink,
          });

      if (args.registeredClubUuids.has(club.uuid) && projectionChanged) {
        changedRegisteredClubUuids.push(club.uuid);
        events.push(
          createEventEnvelope({
            type: SamsEventType.clubUpdated,
            sourceSyncId: args.sourceSyncId,
            payload: {
              uuid: item.sportsclubUuid,
              name: item.name,
              slug: item.nameSlug,
              associationUuid: item.associationUuid,
              associationName: item.associationName,
              logoUrl: publicLogoUrl({
                publicBaseUrl: args.publicLogoBaseUrl,
                logoS3Key: item.logoS3Key,
                fallbackImageLink: item.logoImageLink,
              }),
            },
          }),
        );
      }
    }

    const chunkSize = 25;
    for (let index = 0; index < pageItems.length; index += chunkSize) {
      await args.repos.clubs.upsertMany(
        pageItems.slice(index, index + chunkSize),
      );
    }
    clubsCount += pageItems.length;
    currentPage += 1;
    hasMorePages = data?.last !== true;
    if (hasMorePages) {
      await sleep(500);
    }
  }

  const durationMs = Date.now() - startedAt;
  return {
    clubsCount,
    changedRegisteredClubUuids,
    logoChangedClubUuids,
    events,
    durationMs,
  };
}

async function resolveMissingLogoForUnchangedClub(args: {
  sams: AssociationClubsSyncSams;
  sportsclubUuid: string;
  listLogoUrl: string | null | undefined;
  existingLogo?: { logoImageLink?: string; logoS3Key?: string };
  logoDetailCheckedAt?: string;
}): Promise<{
  logoImageLink?: string;
  logoS3Key?: string;
  shouldUpload: boolean;
  logoDetailCheckedAt?: string;
  clearLogoDetailCheckedAt?: boolean;
}> {
  if (args.existingLogo?.logoS3Key) {
    const preserved = resolveClubLogo({
      incomingLogoUrl: null,
      existing: args.existingLogo,
    });
    return {
      logoImageLink: preserved.logoImageLink,
      logoS3Key: preserved.existingS3Key,
      shouldUpload: false,
      clearLogoDetailCheckedAt: Boolean(
        preserved.existingS3Key || preserved.logoImageLink,
      ),
    };
  }

  const preserved = resolveClubLogo({
    incomingLogoUrl: args.listLogoUrl,
    existing: args.existingLogo,
  });
  if (preserved.shouldUpload) {
    return {
      logoImageLink: preserved.logoImageLink,
      logoS3Key: preserved.existingS3Key,
      shouldUpload: preserved.shouldUpload,
      clearLogoDetailCheckedAt: Boolean(preserved.logoImageLink),
    };
  }
  if (!shouldProbeLogoDetail(args.logoDetailCheckedAt)) {
    return {
      logoImageLink: preserved.logoImageLink,
      logoS3Key: preserved.existingS3Key,
      shouldUpload: false,
      logoDetailCheckedAt: args.logoDetailCheckedAt,
    };
  }

  const resolved = await resolveLogoForClub({
    sams: args.sams,
    sportsclubUuid: args.sportsclubUuid,
    incomingLogoUrl: args.listLogoUrl,
    existing: args.existingLogo,
    fetchDetail: true,
  });
  if (resolved.logoImageLink) {
    return {
      logoImageLink: resolved.logoImageLink,
      logoS3Key: resolved.existingS3Key,
      shouldUpload: resolved.shouldUpload,
      clearLogoDetailCheckedAt: true,
    };
  }
  if (resolved.detailProbeResult === "confirmed_empty") {
    return {
      logoImageLink: preserved.logoImageLink,
      logoS3Key: preserved.existingS3Key,
      shouldUpload: false,
      logoDetailCheckedAt: isoTimestampNow(),
    };
  }
  return {
    logoImageLink: preserved.logoImageLink,
    logoS3Key: preserved.existingS3Key,
    shouldUpload: false,
    logoDetailCheckedAt: args.logoDetailCheckedAt,
  };
}

export function shouldProbeLogoDetail(
  logoDetailCheckedAt: string | undefined,
  now = Date.now(),
): boolean {
  if (!logoDetailCheckedAt) {
    return true;
  }
  const checkedAt = Date.parse(logoDetailCheckedAt);
  if (Number.isNaN(checkedAt)) {
    return true;
  }
  const retryMs = LOGO_DETAIL_PROBE_RETRY_DAYS * 24 * 60 * 60 * 1000;
  return now - checkedAt >= retryMs;
}

export async function resolveLogoForClub(args: {
  sams: AssociationClubsSyncSams;
  sportsclubUuid: string;
  incomingLogoUrl: string | null | undefined;
  existing?: { logoImageLink?: string; logoS3Key?: string };
  fetchDetail: boolean;
}): Promise<ResolvedLogoWithProbe> {
  const resolved = resolveClubLogo({
    incomingLogoUrl: args.incomingLogoUrl,
    existing: args.existing,
  });
  if (resolved.logoImageLink) {
    return { ...resolved, detailProbeResult: "not_attempted" };
  }
  if (!args.fetchDetail) {
    return { ...resolved, detailProbeResult: "not_attempted" };
  }
  try {
    const { data, error } = await args.sams.getSportsclub({
      path: { uuid: args.sportsclubUuid },
    });
    if (error || !data?.uuid) {
      return { ...resolved, detailProbeResult: "failed" };
    }
    const fromDetail = resolveClubLogo({
      incomingLogoUrl: data.logoImageLink,
      existing: args.existing,
    });
    if (fromDetail.logoImageLink) {
      return { ...fromDetail, detailProbeResult: "not_attempted" };
    }
    return { ...fromDetail, detailProbeResult: "confirmed_empty" };
  } catch {
    return { ...resolved, detailProbeResult: "failed" };
  }
}

function clubDataSnapshot(club: {
  name: string;
  associationUuid?: string;
  associationName?: string;
}): string {
  return snapshotVersion({
    name: club.name,
    associationUuid: club.associationUuid,
    associationName: club.associationName,
  });
}

function clubProjectionSnapshot(club: {
  name: string;
  associationUuid?: string;
  associationName?: string;
  logoS3Key?: string;
  logoImageLink?: string;
}): string {
  return snapshotVersion({
    name: club.name,
    associationUuid: club.associationUuid,
    associationName: club.associationName,
    logoS3Key: club.logoS3Key,
    logoImageLink: club.logoImageLink,
  });
}

export async function fetchLogoAndKey(args: {
  sportsclubUuid: string;
  logoUrl: string;
  contentTypeFallback?: string;
}): Promise<{ key: string; body: Buffer; contentType: string } | undefined> {
  try {
    const response = await fetch(args.logoUrl, {
      signal: AbortSignal.timeout(15_000),
      headers: { "User-Agent": "sams-provider/1.0" },
    });
    if (!response.ok) {
      return undefined;
    }
    const body = Buffer.from(await response.arrayBuffer());
    const contentType = sniffImageContentType(
      body,
      response.headers.get("content-type") ?? args.contentTypeFallback,
    );
    return {
      key: logoObjectKey(args.sportsclubUuid, contentType),
      body,
      contentType,
    };
  } catch {
    return undefined;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
