import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The logger writes to ~/.raven/logs; replace the file stream so the test
// touches nothing on disk.
const fakeStream = vi.hoisted(() => ({ write: vi.fn(), end: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  mkdirSync: vi.fn(),
  createWriteStream: vi.fn(() => fakeStream),
}));

describe("logger threshold — LOG_LEVEL set after the module is imported", () => {
  const saved = process.env["LOG_LEVEL"];

  beforeEach(() => {
    vi.resetModules();
    fakeStream.write.mockClear();
    delete process.env["LOG_LEVEL"];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env["LOG_LEVEL"];
    else process.env["LOG_LEVEL"] = saved;
  });

  it("honours a level that loadEnv() provides after import", async () => {
    const { log } = await import("../src/lib/logger.js");
    // The entry point imports this module first and calls loadEnv() afterwards.
    process.env["LOG_LEVEL"] = "DEBUG";

    log("DEBUG", "visible only at DEBUG");

    expect(fakeStream.write).toHaveBeenCalledTimes(1);
    expect(fakeStream.write.mock.calls[0]![0]).toContain("[DEBUG] visible only at DEBUG");
  });

  it("filters below a stricter level provided after import", async () => {
    const { log } = await import("../src/lib/logger.js");
    process.env["LOG_LEVEL"] = "WARN";

    log("INFO", "filtered");
    log("WARN", "kept");

    expect(fakeStream.write).toHaveBeenCalledTimes(1);
    expect(fakeStream.write.mock.calls[0]![0]).toContain("[WARN] kept");
  });

  it("defaults to INFO when no level is set", async () => {
    const { log } = await import("../src/lib/logger.js");

    log("DEBUG", "filtered");
    log("INFO", "kept");

    expect(fakeStream.write).toHaveBeenCalledTimes(1);
  });
});
