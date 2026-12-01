import { describe, it, expect, beforeEach, vi } from "vitest";

const { ensureIndexesMock } = vi.hoisted(() => ({ ensureIndexesMock: vi.fn() }));

vi.mock("@/lib/db/indexes", () => ({ ensureIndexes: ensureIndexesMock }));

import { getMongoClient } from "@/lib/db/client";

const MONGO_URI = "mongodb://localhost:27017/livemaid";

describe("db client", () => {
  beforeEach(() => {
    ensureIndexesMock.mockReset();
    delete process.env.MONGODB_URI;
    delete globalThis.__livemaidMongoClient;
    delete globalThis.__livemaidMongoIndexes;
  });

  it("does not throw at import time", () => {
    expect(getMongoClient).toBeDefined();
  });

  it("throws at call time when MONGODB_URI is missing", async () => {
    await expect(getMongoClient()).rejects.toThrow("MONGODB_URI is not set");
  });

  it("retries index initialization after an incomplete attempt", async () => {
    process.env.MONGODB_URI = MONGO_URI;
    ensureIndexesMock.mockResolvedValue(false);

    await expect(getMongoClient()).resolves.toBeDefined();
    expect(ensureIndexesMock).toHaveBeenCalledTimes(1);

    ensureIndexesMock.mockResolvedValue(true);
    await expect(getMongoClient()).resolves.toBeDefined();
    expect(ensureIndexesMock).toHaveBeenCalledTimes(2);

    // Successful initialization is cached.
    await expect(getMongoClient()).resolves.toBeDefined();
    expect(ensureIndexesMock).toHaveBeenCalledTimes(2);
  });

  it("rejects and retries on the next call when index initialization throws", async () => {
    process.env.MONGODB_URI = MONGO_URI;
    ensureIndexesMock.mockRejectedValueOnce(new Error("mongo unavailable"));

    await expect(getMongoClient()).rejects.toThrow("mongo unavailable");
    expect(ensureIndexesMock).toHaveBeenCalledTimes(1);

    ensureIndexesMock.mockResolvedValue(true);
    await expect(getMongoClient()).resolves.toBeDefined();
    expect(ensureIndexesMock).toHaveBeenCalledTimes(2);
  });

  it("initializes indexes only once when they succeed", async () => {
    process.env.MONGODB_URI = MONGO_URI;
    ensureIndexesMock.mockResolvedValue(true);

    await expect(getMongoClient()).resolves.toBeDefined();
    await expect(getMongoClient()).resolves.toBeDefined();

    expect(ensureIndexesMock).toHaveBeenCalledTimes(1);
  });
});
