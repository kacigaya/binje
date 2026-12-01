import { describe, expect, test } from "bun:test";
import { createTtlCache } from "@/lib/ttl-cache";

describe("createTtlCache", () => {
  test("shares one load between concurrent callers", async () => {
    let loads = 0;
    const cache = createTtlCache<string>(60_000);
    const load = () =>
      new Promise<string>((resolve) => {
        loads++;
        setTimeout(() => resolve("value"), 10);
      });
    const [a, b] = await Promise.all([cache.get("key", load), cache.get("key", load)]);
    expect(a).toBe("value");
    expect(b).toBe("value");
    expect(loads).toBe(1);
  });

  test("serves a failure for the failure window instead of re-attacking the upstream", async () => {
    let loads = 0;
    const cache = createTtlCache<string>(60_000, 500, 30_000);
    const load = () => {
      loads++;
      return Promise.reject(new Error("down"));
    };
    await expect(cache.get("key", load)).rejects.toThrow("down");
    await expect(cache.get("key", load)).rejects.toThrow("down");
    expect(loads).toBe(1);
  });

  test("retries immediately when no failure window is configured", async () => {
    let loads = 0;
    const cache = createTtlCache<string>(60_000);
    const load = () => {
      loads++;
      return Promise.reject(new Error("down"));
    };
    await expect(cache.get("key", load)).rejects.toThrow("down");
    await expect(cache.get("key", load)).rejects.toThrow("down");
    expect(loads).toBe(2);
  });

  test("caps entries and drops the oldest first", async () => {
    let loads = 0;
    const cache = createTtlCache<string>(60_000, 2);
    const load = (value: string) => () => {
      loads++;
      return Promise.resolve(value);
    };
    expect(await cache.get("a", load("1"))).toBe("1");
    expect(await cache.get("b", load("2"))).toBe("2");
    expect(await cache.get("c", load("3"))).toBe("3");
    expect(await cache.get("a", load("1"))).toBe("1");
    expect(loads).toBe(4);
  });
});
