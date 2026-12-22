export type ExistingLogo = {
  logoImageLink?: string;
  logoS3Key?: string;
};

export type ResolvedLogo = {
  logoImageLink?: string;
  shouldUpload: boolean;
  existingS3Key?: string;
};

/**
 * Paginated SAMS club lists often return `logoImageLink: null` even when a logo exists.
 * Keep the previously stored URL/key unless the API returns a fresh URL.
 */
export function resolveClubLogo(args: {
  incomingLogoUrl: string | null | undefined;
  existing?: ExistingLogo;
}): ResolvedLogo {
  const incoming = args.incomingLogoUrl?.trim() || undefined;
  if (incoming) {
    return {
      logoImageLink: incoming,
      shouldUpload: true,
      existingS3Key: args.existing?.logoS3Key,
    };
  }
  const storedLink = args.existing?.logoImageLink;
  if (storedLink && !args.existing?.logoS3Key) {
    return {
      logoImageLink: storedLink,
      shouldUpload: true,
      existingS3Key: undefined,
    };
  }
  return {
    logoImageLink: storedLink,
    shouldUpload: false,
    existingS3Key: args.existing?.logoS3Key,
  };
}

/** Prefer magic bytes over misleading file extensions or SAMS content-type headers. */
export function sniffImageContentType(
  body: Buffer,
  headerValue?: string | null,
): string {
  if (
    body.length >= 3 &&
    body[0] === 0xff &&
    body[1] === 0xd8 &&
    body[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    body.length >= 8 &&
    body[0] === 0x89 &&
    body[1] === 0x50 &&
    body[2] === 0x4e &&
    body[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    body.length >= 6 &&
    body[0] === 0x47 &&
    body[1] === 0x49 &&
    body[2] === 0x46 &&
    body[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    body.length >= 12 &&
    body.toString("ascii", 0, 4) === "RIFF" &&
    body.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  const header = headerValue?.split(";")[0]?.trim();
  if (header) {
    return header;
  }
  return "image/png";
}

export function publicLogoUrl(args: {
  publicBaseUrl: string;
  logoS3Key?: string;
  fallbackImageLink?: string;
}): string | null {
  if (args.logoS3Key && args.publicBaseUrl) {
    return `${args.publicBaseUrl.replace(/\/$/, "")}/${args.logoS3Key}`;
  }
  return args.fallbackImageLink ?? null;
}

export function logoObjectKey(
  sportsclubUuid: string,
  contentType: string,
): string {
  const ext = contentType.includes("jpeg")
    ? "jpg"
    : contentType.includes("gif")
      ? "gif"
      : contentType.includes("webp")
        ? "webp"
        : "png";
  return `sams-logos/${sportsclubUuid}.${ext}`;
}
