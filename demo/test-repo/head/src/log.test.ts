import { describe, it, expect, vi } from "vitest";
import { log } from "./log.js";

describe("log", () => {
  it("prints the message", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    log("hello");
    expect(spy).toHaveBeenCalledWith("hello");
    spy.mockRestore();
  });
  it("prints an empty message", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    log("");
    expect(spy).toHaveBeenCalledWith("");
    spy.mockRestore();
  });
});
