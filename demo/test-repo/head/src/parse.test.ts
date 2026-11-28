import { describe, it, expect } from "vitest";
import { parseDue } from "./parse.js";

describe("parseDue", () => {
  it("parses YYYY-MM-DD as a UTC date", () => {
    expect(parseDue("2026-11-30")?.toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });
  it("returns null for garbage", () => {
    expect(parseDue("not a date")).toBeNull();
  });
});
