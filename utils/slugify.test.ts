import { describe, expect, it } from "vitest";
import { slugify } from "./slugify";

describe("slugify", () => {
  it("converts umlauts and spaces", () => {
    expect(slugify("VC Müllheim")).toBe("vc-muellheim");
    expect(slugify("Markgräfler Volleys")).toBe("markgraefler-volleys");
  });
});
