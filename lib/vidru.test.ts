import { describe, expect, test } from "bun:test";
import * as nativeDecryptor from "../native/decryptor/index.js";
import {
  capWasmMemory,
  decryptStreamUrls,
  pageConfig,
  parseHostToken,
  streamUrlsPayload,
  withHostToken,
} from "@/lib/vidru";

// alloc() -> 0 and decrypt(ptr, len) -> len - 12: an identity "cipher" with
// the provider's export shape, so the plaintext is the input after its nonce.
const IDENTITY_DECRYPTOR = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x0c, 0x02, 0x60, 0x01, 0x7f, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x03, 0x02, 0x00, 0x01,
  0x05, 0x03, 0x01, 0x00, 0x01,
  0x07, 0x1c, 0x03,
  0x06, ...new TextEncoder().encode("memory"), 0x02, 0x00,
  0x05, ...new TextEncoder().encode("alloc"), 0x00, 0x00,
  0x07, ...new TextEncoder().encode("decrypt"), 0x00, 0x01,
  0x0a, 0x0e, 0x02,
  0x04, 0x00, 0x41, 0x00, 0x0b,
  0x07, 0x00, 0x20, 0x01, 0x41, 0x0c, 0x6b, 0x0b,
]);

// The addon is optional locally but CI builds it, so a missing artifact there is a failure.
function skipNativeAddon(): boolean {
  if (nativeDecryptor.available) return false;
  if (process.env.CI) throw new Error("Native decryptor addon is missing.");
  return true;
}

describe("pageConfig", () => {
  test("reads an inline config line", () => {
    const html = `<script>window.CFG = {"playerUrl":"/embed/player/movie/1?vs=a","n":"};x"};</script>\n<script>var CFG = window.CFG || {};</script>`;
    expect(pageConfig(html, "CFG")).toEqual({ playerUrl: "/embed/player/movie/1?vs=a", n: "};x" });
    expect(pageConfig("window.CONFIG = {\"apiToken\":\"t\"};\n", "CONFIG")).toEqual({ apiToken: "t" });
  });

  test("returns undefined for a missing or broken config", () => {
    expect(pageConfig("<p>none</p>", "CFG")).toBeUndefined();
    expect(pageConfig("window.CFG = {broken};", "CFG")).toBeUndefined();
  });
});

describe("streamUrlsPayload", () => {
  test("keeps plain lists and drops non-http entries", () => {
    expect(
      streamUrlsPayload({ status_code: "200", data: { stream_urls: ["https://a.test/m.m3u8", "file:///etc/passwd"] } }),
    ).toEqual({ urls: ["https://a.test/m.m3u8"] });
  });

  test("hands encrypted lists to the decryptor", () => {
    expect(
      streamUrlsPayload({
        status_code: "200",
        data: { stream_urls: "c2VjcmV0" },
        vs: { w: 7, wasm_url: "https://data.test/wasm.php?w=7" },
      }),
    ).toEqual({ encrypted: "c2VjcmV0", wasmUrl: "https://data.test/wasm.php?w=7", window: "7" });
  });

  test("rejects errors and missing streams", () => {
    expect(() => streamUrlsPayload({ status_code: "403", error: "invalid api token" })).toThrow();
    expect(() => streamUrlsPayload({ status_code: "200", data: { stream_urls: "x" } })).toThrow();
  });
});

describe("decryptStreamUrls", () => {
  const decryptModule = new WebAssembly.Module(IDENTITY_DECRYPTOR);

  test("reads the plaintext after the nonce and keeps http URLs", async () => {
    const plain = "https://a.test/1/master.m3u8\njavascript:alert(1)\nhttps://b.test/2/master.m3u8\n";
    const input = Buffer.concat([Buffer.alloc(12), Buffer.from(plain)]).toString("base64");
    expect(await decryptStreamUrls(decryptModule, input)).toEqual([
      "https://a.test/1/master.m3u8",
      "https://b.test/2/master.m3u8",
    ]);
  });

  test("rejects a payload shorter than its nonce", async () => {
    await expect(decryptStreamUrls(decryptModule, Buffer.alloc(4).toString("base64"))).rejects.toThrow();
  });

  test("stops a decryptor that never returns", async () => {
    // Same module with decrypt's body replaced by `loop br 0 end unreachable`.
    const looping = new Uint8Array([
      ...IDENTITY_DECRYPTOR.subarray(0, IDENTITY_DECRYPTOR.length - 16),
      0x0a, 0x0f, 0x02,
      0x04, 0x00, 0x41, 0x00, 0x0b,
      0x08, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x00, 0x0b,
    ]);
    const input = Buffer.alloc(20).toString("base64");
    await expect(decryptStreamUrls(new WebAssembly.Module(looping), input)).rejects.toThrow("timed out");
  });

  test("decrypts through the native addon when it is available", async () => {
    if (skipNativeAddon()) return;
    nativeDecryptor.configure({ threads: 4, queue: 100, deadlineMs: 100, memoryMiB: 16, modules: 4 });
    const id = await nativeDecryptor.compileModule(Buffer.from(capWasmMemory(IDENTITY_DECRYPTOR)));
    const plain = "https://a.test/1/master.m3u8\njavascript:alert(1)\nhttps://b.test/2/master.m3u8\n";
    const input = Buffer.concat([Buffer.alloc(12), Buffer.from(plain)]).toString("base64");
    expect(await decryptStreamUrls({ native: id }, input)).toEqual([
      "https://a.test/1/master.m3u8",
      "https://b.test/2/master.m3u8",
    ]);
  });

  test("stops a native decryptor that never returns", async () => {
    if (skipNativeAddon()) return;
    nativeDecryptor.configure({ threads: 4, queue: 100, deadlineMs: 100, memoryMiB: 16, modules: 4 });
    const looping = new Uint8Array([
      ...IDENTITY_DECRYPTOR.subarray(0, IDENTITY_DECRYPTOR.length - 16),
      0x0a, 0x0f, 0x02,
      0x04, 0x00, 0x41, 0x00, 0x0b,
      0x08, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x00, 0x0b,
    ]);
    const id = await nativeDecryptor.compileModule(Buffer.from(capWasmMemory(looping)));
    await expect(decryptStreamUrls({ native: id }, Buffer.alloc(20).toString("base64"))).rejects.toThrow();
  });

  test("reports an evicted native module id so the caller can drop its handle", async () => {
    if (skipNativeAddon()) return;
    nativeDecryptor.configure({ threads: 4, queue: 100, deadlineMs: 100, memoryMiB: 16, modules: 4 });
    const variant = (name: string) =>
      Buffer.concat([IDENTITY_DECRYPTOR, Buffer.from([0x00, 0x02, 0x01, name.charCodeAt(0)])]);
    const ids: number[] = [];
    for (const name of ["a", "b", "c", "d", "e"]) {
      ids.push(await nativeDecryptor.compileModule(Buffer.from(capWasmMemory(variant(name)))));
    }
    const input = Buffer.concat([Buffer.alloc(12), Buffer.from("https://a.test/1/master.m3u8\n")]).toString("base64");
    await expect(decryptStreamUrls({ native: ids[0] }, input)).rejects.toThrow("Unknown WebAssembly module.");
    expect(await decryptStreamUrls({ native: ids[4] }, input)).toEqual(["https://a.test/1/master.m3u8"]);
  });

  test("rejects a module with several memories", async () => {
    if (skipNativeAddon()) return;
    nativeDecryptor.configure({ threads: 4, queue: 100, deadlineMs: 100, memoryMiB: 16, modules: 4 });
    const multiMemory = new Uint8Array([
      ...IDENTITY_DECRYPTOR.subarray(0, 22),
      0x05, 0x05, 0x02, 0x00, 0x01, 0x00, 0x01,
      ...IDENTITY_DECRYPTOR.subarray(27),
    ]);
    await expect(nativeDecryptor.compileModule(Buffer.from(multiMemory))).rejects.toThrow();
  });

  test("rejects work beyond the bounded queue", async () => {
    if (skipNativeAddon()) return;
    nativeDecryptor.configure({ threads: 4, queue: 100, deadlineMs: 100, memoryMiB: 16, modules: 4 });
    const looping = new Uint8Array([
      ...IDENTITY_DECRYPTOR.subarray(0, IDENTITY_DECRYPTOR.length - 16),
      0x0a, 0x0f, 0x02,
      0x04, 0x00, 0x41, 0x00, 0x0b,
      0x08, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x00, 0x0b,
    ]);
    const id = await nativeDecryptor.compileModule(Buffer.from(capWasmMemory(looping)));
    const calls = Array.from({ length: 105 }, (_, index) =>
      decryptStreamUrls({ native: id }, Buffer.concat([Buffer.alloc(12), Buffer.alloc(index + 1)]).toString("base64"))
        .then(() => "ok", (error: unknown) => String((error as Error)?.message ?? error)),
    );
    const outcomes = await Promise.all(calls);
    expect(outcomes.filter((outcome) => outcome.includes("Decrypt queue is full.")).length).toBeGreaterThan(0);
  });
});

describe("capWasmMemory", () => {
  test("adds a maximum so the module cannot grow memory without bound", () => {
    const capped = new WebAssembly.Module(capWasmMemory(IDENTITY_DECRYPTOR));
    const { memory } = new WebAssembly.Instance(capped, {}).exports as { memory: WebAssembly.Memory };
    expect(memory.buffer.byteLength).toBe(65536);
    expect(() => memory.grow(255)).not.toThrow();
    expect(() => memory.grow(1)).toThrow();
  });

  test("keeps a lower maximum the module already declares", () => {
    const at = IDENTITY_DECRYPTOR.indexOf(0x05, 8);
    // Memory entry flags 1, min 1, max 2.
    const bounded = new Uint8Array([...IDENTITY_DECRYPTOR.subarray(0, at), 0x05, 0x04, 0x01, 0x01, 0x01, 0x02, ...IDENTITY_DECRYPTOR.subarray(at + 5)]);
    const { memory } = new WebAssembly.Instance(new WebAssembly.Module(capWasmMemory(bounded)), {}).exports as { memory: WebAssembly.Memory };
    expect(() => memory.grow(1)).not.toThrow();
    expect(() => memory.grow(1)).toThrow();
  });

  test("rejects a module that starts above the cap", () => {
    const large = new Uint8Array(IDENTITY_DECRYPTOR);
    // The memory entry is flags 0, min 1; raise min to 512 pages (two-byte LEB 0x80 0x04).
    const at = large.indexOf(0x05, 8);
    const huge = new Uint8Array([...large.subarray(0, at), 0x05, 0x04, 0x01, 0x00, 0x80, 0x04, ...large.subarray(at + 5)]);
    expect(() => capWasmMemory(huge)).toThrow();
  });
});

describe("host tokens", () => {
  test("parses text and JSON answers, rejecting unsafe values", () => {
    expect(parseHostToken(" eyJ.a-b_c \n")).toBe("eyJ.a-b_c");
    expect(parseHostToken('{"token":"abc.def"}')).toBe("abc.def");
    expect(parseHostToken('"abc"')).toBe("abc");
    expect(parseHostToken("<html>429</html>")).toBeUndefined();
    expect(parseHostToken("a&b=c")).toBeUndefined();
  });

  test("stamps the placeholder or the token query", () => {
    expect(withHostToken("https://a.test/pl/x/master.m3u8", "t1")).toBe("https://a.test/pl/x/master.m3u8?token=t1");
    expect(withHostToken("https://a.test/__TOKEN__/master.m3u8", "t1")).toBe("https://a.test/t1/master.m3u8");
  });
});
