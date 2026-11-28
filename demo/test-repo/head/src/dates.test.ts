import { describe, it, expect } from "vitest";
import { formatDue } from "./dates.js";

describe("formatDue", () => {
  it("formats a UTC deadline as YYYY-MM-DD", () => {
    expect(formatDue(new Date("2026-11-30T00:00:00Z"))).toBe("2026-11-30");
  });
  it("formats another date", () => {
    expect(formatDue(new Date("2026-01-05T12:00:00Z"))).toBe("2026-01-05");
  });
});
