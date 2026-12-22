import { describe, expect, it } from "bun:test";
import {
  publicLogoUrl,
  resolveClubLogo,
  sniffImageContentType,
} from "./preserve";

describe("logo preservation", () => {
  it("keeps the stored logo when the paginated API returns null", () => {
    const resolved = resolveClubLogo({
      incomingLogoUrl: null,
      existing: {
        logoImageLink: "https://sams.example/logo.png",
        logoS3Key: "sams-logos/club.png",
      },
    });
    expect(resolved.shouldUpload).toBe(false);
    expect(resolved.logoImageLink).toBe("https://sams.example/logo.png");
    expect(resolved.existingS3Key).toBe("sams-logos/club.png");
  });

  it("uploads stored URLs that were never mirrored to S3", () => {
    const resolved = resolveClubLogo({
      incomingLogoUrl: null,
      existing: { logoImageLink: "https://sams.example/logo.png" },
    });
    expect(resolved.shouldUpload).toBe(true);
    expect(resolved.logoImageLink).toBe("https://sams.example/logo.png");
    expect(resolved.existingS3Key).toBeUndefined();
  });

  it("re-uploads when SAMS returns a fresh URL", () => {
    const resolved = resolveClubLogo({
      incomingLogoUrl: "https://sams.example/new.png",
      existing: {
        logoImageLink: "https://sams.example/old.png",
        logoS3Key: "sams-logos/club.png",
      },
    });
    expect(resolved.shouldUpload).toBe(true);
    expect(resolved.logoImageLink).toBe("https://sams.example/new.png");
  });

  it("prefers the mirrored public object URL", () => {
    expect(
      publicLogoUrl({
        publicBaseUrl: "https://cdn.example",
        logoS3Key: "sams-logos/club.png",
        fallbackImageLink: "https://sams.example/logo.png",
      }),
    ).toBe("https://cdn.example/sams-logos/club.png");
  });
});

describe("sniffImageContentType", () => {
  it("detects JPEG bytes even when headers claim PNG", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(sniffImageContentType(jpeg, "image/png")).toBe("image/jpeg");
  });
});
