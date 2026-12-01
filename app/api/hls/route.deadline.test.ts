import { afterEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";
import { allowStreamHost } from "@/lib/hls-hosts";
import { GET } from "./route";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.BINJE_FETCH_TIMEOUT_MS;
  delete process.env.BINJE_STREAM_STALL_MS;
  delete process.env.BINJE_CONSUMER_IDLE_MS;
});

test("aborts a sniffed body that stalls before its read deadline", async () => {
  process.env.BINJE_FETCH_TIMEOUT_MS = "200";
  allowStreamHost("https://203.0.113.30/segment.ts");
  let aborted = false;
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
    }, { once: true });
    return new Response(new ReadableStream({
      pull() {
        // Never enqueues: an upstream that trickles nothing.
      },
    }), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "64" } });
  }) as unknown as typeof fetch;
  const started = Date.now();
  const response = await GET(new NextRequest("https://binje.test/api/hls?url=https://203.0.113.30/segment.ts"));
  expect(response.status).toBe(502);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(aborted).toBe(true);
});

test("keeps a healthy stream alive while the client reads slowly", async () => {
  process.env.BINJE_STREAM_STALL_MS = "200";
  allowStreamHost("https://203.0.113.31/segment.ts");
  const chunks = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    let source: ReadableStreamController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    });
    init?.signal?.addEventListener("abort", () => {
      source?.error(new Error("aborted"));
    }, { once: true });
    return new Response(body, { status: 200, headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;
  const response = await GET(new NextRequest("https://binje.test/api/hls?url=https://203.0.113.31/segment.ts"));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(new Uint8Array((await reader.read()).value!)).toEqual(new Uint8Array(0));
  expect(new Uint8Array((await reader.read()).value!)).toEqual(new Uint8Array([1]));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const third = await reader.read();
  expect(third.done).toBe(false);
  expect(new Uint8Array(third.value!)).toEqual(new Uint8Array([2]));
});

test("aborts a sniffed body that trickles chunks inside the per-read deadline", async () => {
  process.env.BINJE_FETCH_TIMEOUT_MS = "300";
  allowStreamHost("https://203.0.113.32/segment.ts");
  globalThis.fetch = mock(async () => {
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        controller.enqueue(new Uint8Array(16));
      },
    }), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "64" } });
  }) as unknown as typeof fetch;
  const started = Date.now();
  const response = await GET(new NextRequest("https://binje.test/api/hls?url=https://203.0.113.32/segment.ts"));
  expect(response.status).toBe(502);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("aborts an upstream when its client stops reading mid-stream", async () => {
  process.env.BINJE_CONSUMER_IDLE_MS = "200";
  allowStreamHost("https://203.0.113.33/segment.ts");
  let aborted = false;
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    let source: ReadableStreamController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      pull(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    });
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
      source?.error(new Error("aborted"));
    }, { once: true });
    return new Response(body, { status: 200, headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;
  const response = await GET(new NextRequest("https://binje.test/api/hls?url=https://203.0.113.33/segment.ts"));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  expect((await reader.read()).done).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const buffered = await reader.read();
  expect(buffered.done).toBe(false);
  await expect(reader.read()).rejects.toThrow();
  expect(aborted).toBe(true);
});
