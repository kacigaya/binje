import { Worker } from "node:worker_threads";
import * as nativeDecryptor from "../native/decryptor/index.js";
import { fetchPublic } from "@/lib/safe-fetch";
import {
  fetchJson,
  fetchText,
  firstInOrder,
  httpUrl,
  isPlayableManifest,
  isRecord,
  resolveKey,
  type ResolveParams,
  type ResolvedStream,
} from "@/lib/stream-check";
import { createTtlCache } from "@/lib/ttl-cache";

// The "Vidru" server. ythd.org chains vs_src.php and a vidsrc.sh page to mint a
// single-use data.vidsrc.sh api_token. Tokens are short-lived; Turnstile gates only the player page.
const EMBED = "https://ythd.org";
const MAX_WASM_BYTES = 1024 * 1024;
const NONCE_BYTES = 12;
const cache = createTtlCache<ResolvedStream>(10 * 60 * 1000, 500, 30_000);
// generate.php answers 429 when asked often; its tokens last about four hours.
const hostTokens = createTtlCache<string>(60 * 60 * 1000, 50);
// The decryptor rotates every few minutes and is shared by every title.
// A native handle is a compiled module id inside the shared native addon.
type NativeDecryptor = { readonly native: number };
type Decryptor = WebAssembly.Module | NativeDecryptor;
const decryptors = createTtlCache<Decryptor>(10 * 60 * 1000, 4);

function envNumber(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

let nativeConfigured = false;
function configureNativeDecryptor() {
  if (nativeConfigured) return;
  nativeDecryptor.configure({
    threads: envNumber("BINJE_DECRYPTOR_THREADS", 4),
    queue: envNumber("BINJE_DECRYPTOR_QUEUE", 100),
    deadlineMs: envNumber("BINJE_DECRYPTOR_DEADLINE_MS", 2000),
    memoryMiB: 16,
    modules: 8,
  });
  nativeConfigured = true;
}

// Pages embed their config as `window.NAME = {...};` on one line, ending
// the line or its inline <script>.
export function pageConfig(html: string, name: "CFG" | "CONFIG"): Record<string, unknown> | undefined {
  const json = new RegExp(`window\\.${name}\\s*=\\s*(\\{.*?\\})\\s*;\\s*(?:</script>|$)`, "m").exec(html)?.[1];
  if (!json) return;
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : undefined;
  } catch {
    return;
  }
}

function text(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

// stream_urls is either a plain list or base64 nonce||ciphertext that the
// player's WebAssembly module decrypts in place.
export function streamUrlsPayload(body: unknown): { urls: string[] } | { encrypted: string; wasmUrl: string; window: string } {
  if (!isRecord(body) || String(body.status_code ?? body.status ?? "200") !== "200" || !isRecord(body.data)) {
    throw new Error("Vidru has no stream.");
  }
  const streams = body.data.stream_urls;
  if (Array.isArray(streams)) return { urls: streams.flatMap((url) => httpUrl(url) ?? []) };
  const vs = isRecord(body.vs) ? body.vs : {};
  const wasmUrl = httpUrl(vs.wasm_url);
  if (typeof streams !== "string" || !wasmUrl) throw new Error("Vidru has no stream.");
  return { encrypted: streams, wasmUrl, window: String(vs.w ?? wasmUrl) };
}

// The real module asks for 4 pages (256 KiB) and declares no maximum.
const MAX_MEMORY_PAGES = 256;

function readLeb(bytes: Uint8Array, start: number): [value: number, end: number] {
  let value = 0;
  let shift = 0;
  let position = start;
  for (;;) {
    if (position >= bytes.length || shift > 28) throw new Error("Unexpected Vidru decryptor.");
    const byte = bytes[position++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value >>> 0, position];
    shift += 7;
  }
}

function leb(value: number): number[] {
  const out: number[] = [];
  do {
    const byte = value & 0x7f;
    value >>>= 7;
    out.push(value ? byte | 0x80 : byte);
  } while (value);
  return out;
}

// Give the module's one memory a maximum of at most 16 MiB, so growing past it fails inside the module
// instead of exhausting the server. Section 5 holds memories; its entries are flags, min[, max].
export function capWasmMemory(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  let position = 8;
  while (position < bytes.length) {
    const id = bytes[position];
    const [size, body] = readLeb(bytes, position + 1);
    const end = body + size;
    if (id === 5) {
      const [count, entry] = readLeb(bytes, body);
      const [flags, afterFlags] = readLeb(bytes, entry);
      const [minimum, afterMin] = readLeb(bytes, afterFlags);
      const [maximum, afterEntry] = flags & 1 ? readLeb(bytes, afterMin) : [MAX_MEMORY_PAGES, afterMin];
      if (count !== 1 || flags > 1 || afterEntry !== end || minimum > MAX_MEMORY_PAGES) {
        throw new Error("Unexpected Vidru decryptor.");
      }
      const section = [1, 1, ...leb(minimum), ...leb(Math.min(maximum, MAX_MEMORY_PAGES))];
      const sizeBytes = leb(section.length);
      const patched = new Uint8Array(position + 1 + sizeBytes.length + section.length + (bytes.length - end));
      patched.set(bytes.subarray(0, position));
      let offset = position;
      patched[offset++] = 5;
      for (const byte of sizeBytes) patched[offset++] = byte;
      for (const byte of section) patched[offset++] = byte;
      patched.set(bytes.subarray(end), offset);
      return patched;
    }
    position = end;
  }
  return new Uint8Array(bytes);
}

// Reads at most maxBytes, rejecting instead of buffering a larger body, so a
// chunked response cannot exhaust memory before the size check runs.
async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel();
  if (total > maxBytes) throw new Error("Vidru decryptor unavailable.");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function decryptor(wasmUrl: string, window: string) {
  return decryptors.get(window, async () => {
    const response = await fetchPublic(wasmUrl, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!response.ok || Number(response.headers.get("content-length") ?? 0) > MAX_WASM_BYTES) {
      await response.body?.cancel();
      throw new Error("Vidru decryptor unavailable.");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBounded(response, MAX_WASM_BYTES);
    } catch {
      throw new Error("Vidru decryptor unavailable.");
    }
    if (bytes.byteLength > MAX_WASM_BYTES || bytes.byteLength === 0) throw new Error("Vidru decryptor unavailable.");
    const capped = capWasmMemory(bytes);
    // The native addon compiles once per module and shares the result; the worker
    // path compiles per cache entry instead. Both reject modules with imports.
    if (nativeDecryptor.available) {
      try {
        configureNativeDecryptor();
        return { native: await nativeDecryptor.compileModule(Buffer.from(capped)) } as Decryptor;
      } catch {
        // Fall back to the worker path for this rotation.
      }
    }
    const decryptModule = await WebAssembly.compile(capped);
    // No imports means the module can only compute: no host access at all.
    const exports = WebAssembly.Module.exports(decryptModule);
    const has = (name: string, kind: string) => exports.some((entry) => entry.name === name && entry.kind === kind);
    if (WebAssembly.Module.imports(decryptModule).length > 0 || !has("alloc", "function") || !has("decrypt", "function") || !has("memory", "memory")) {
      throw new Error("Unexpected Vidru decryptor.");
    }
    return decryptModule;
  });
}

// The module is untrusted code. It runs in a worker that is stopped when it overruns, so a
// looping module cannot hold the server.
const DECRYPT_TIMEOUT_MS = 2000;
// The native queue can hold a request past its deadline; a decrypt still
// waiting after twice the deadline has already failed its resolve budget.
const NATIVE_DECRYPT_TIMEOUT_MS = 4000;
const DECRYPT_WORKER = `
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const { decryptModule, input, nonceBytes } = workerData;
const { exports } = new WebAssembly.Instance(decryptModule, {});
const { alloc, decrypt, memory } = exports;
if (typeof alloc !== "function" || typeof decrypt !== "function" || !(memory instanceof WebAssembly.Memory)) {
  throw new Error("Unexpected Vidru decryptor.");
}
const pointer = Number(alloc(input.length));
new Uint8Array(memory.buffer, pointer, input.length).set(input);
const length = Number(decrypt(pointer, input.length));
if (!Number.isInteger(length) || length < 0 || length > input.length - nonceBytes) {
  throw new Error("Invalid Vidru stream list.");
}
parentPort.postMessage(new TextDecoder().decode(new Uint8Array(memory.buffer, pointer + nonceBytes, length)));
`;

// The encrypted list is upstream-controlled text; decode only bounded input.
const MAX_ENCRYPTED_CHARS = 4 * 1024 * 1024;

export function decryptStreamUrls(decryptor: Decryptor, encrypted: string): Promise<string[]> {
  if (encrypted.length > MAX_ENCRYPTED_CHARS) {
    return Promise.reject(new Error("Vidru stream list is too large."));
  }
  const input = Buffer.from(encrypted, "base64");
  if (!(decryptor instanceof WebAssembly.Module)) {
    return (async () => {
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Vidru decryptor timed out.")), NATIVE_DECRYPT_TIMEOUT_MS);
      });
      try {
        const plain = await Promise.race([nativeDecryptor.decrypt(decryptor.native, input, NONCE_BYTES), timeout]);
        return plain.toString("utf8").split("\n").flatMap((url) => httpUrl(url.trim()) ?? []);
      } finally {
        clearTimeout(timer!);
      }
    })();
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(DECRYPT_WORKER, { eval: true, workerData: { decryptModule: decryptor, input, nonceBytes: NONCE_BYTES } });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Vidru decryptor timed out."));
      void worker.terminate();
    }, DECRYPT_TIMEOUT_MS);
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      action();
    };
    worker.once("message", (plain: string) => {
      settle(() => resolve(plain.split("\n").flatMap((url) => httpUrl(url.trim()) ?? [])));
    });
    worker.once("error", (error) => {
      settle(() => reject(error));
    });
    worker.once("exit", () => {
      settle(() => reject(new Error("Vidru decryptor stopped.")));
    });
  });
}

// The native module cache can evict a handle the JS cache still holds after a
// rotation wave; drop the stale handle and retry once with a fresh compile.
async function decryptWithRetry(payload: { encrypted: string; wasmUrl: string; window: string }): Promise<string[]> {
  const handle = await decryptor(payload.wasmUrl, payload.window);
  try {
    return await decryptStreamUrls(handle, payload.encrypted);
  } catch (error) {
    if ("native" in handle && error instanceof Error && error.message.includes("Unknown WebAssembly module.")) {
      decryptors.delete(payload.window);
      return decryptStreamUrls(await decryptor(payload.wasmUrl, payload.window), payload.encrypted);
    }
    throw error;
  }
}

// Answered as plain text or JSON; the token is a JWT bound to this server's IP.
export function parseHostToken(body: string): string | undefined {
  let token = body.trim();
  if (token.startsWith("{") || token.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(token);
      token = typeof value === "string" ? value : isRecord(value) ? (text(value.token) ?? text(value.data) ?? "") : "";
    } catch {
      return;
    }
  }
  return /^[\w.-]+$/.test(token) ? token : undefined;
}

function hostToken(origin: string) {
  return hostTokens.get(origin, async () => {
    const token = parseHostToken(await fetchText(`${origin}/generate.php`));
    if (!token) throw new Error("No Vidru host token.");
    return token;
  });
}

export function withHostToken(url: string, token: string) {
  if (url.includes("__TOKEN__")) return url.split("__TOKEN__").join(token);
  const stamped = new URL(url);
  stamped.searchParams.set("token", token);
  return stamped.href;
}

async function streamUrls({ type, id, season, episode }: ResolveParams) {
  const query = new URLSearchParams({ type, id });
  if (type === "tv") {
    query.set("season", season);
    query.set("episode", episode);
  }
  const wrapper = await fetchJson(`${EMBED}/vs_src.php?${query}`, { referer: `${EMBED}/` });
  const landing = httpUrl(isRecord(wrapper) ? wrapper.src : undefined);
  if (!landing) throw new Error("Vidru has no player.");
  const host = `${new URL(landing).origin}/`;

  const landingConfig = pageConfig(await fetchText(landing, { referer: `${EMBED}/` }), "CFG");
  const playerPage = httpUrl(landingConfig?.playerUrl, landing);
  if (!playerPage) throw new Error("Vidru has no player.");
  const config = pageConfig(await fetchText(playerPage, { referer: host }), "CONFIG");
  const apiToken = text(config?.apiToken);
  const base = httpUrl(config?.api) ?? httpUrl(config?.streamBase);
  if (!apiToken || !base) throw new Error("Vidru has no stream.");

  const api = new URL(base);
  if (!config?.api) {
    api.searchParams.set("season", season);
    api.searchParams.set("episode", episode);
    api.searchParams.set("stream_urls", "");
  }
  api.searchParams.set("api_token", apiToken);
  const payload = streamUrlsPayload(
    await fetchJson(api.href, { referer: host, headers: { origin: host.slice(0, -1) } }),
  );
  const urls =
    "urls" in payload
      ? payload.urls
      : await decryptWithRetry(payload);
  // The stream CDNs refuse any Origin but the player host's.
  return { urls, referer: host };
}

export function resolveVidruStream(params: ResolveParams): Promise<ResolvedStream> {
  return cache.get(resolveKey(params), async () => {
    const { urls, referer } = await streamUrls(params);
    // A host whose token fails only drops its own URLs.
    const url = await firstInOrder(
      urls.map(async (raw) => {
        const url = withHostToken(raw, await hostToken(new URL(raw).origin));
        if (!(await isPlayableManifest(url, referer))) throw new Error("Unplayable stream.");
        return url;
      }),
    );
    return { url, tracks: [], referer };
  });
}
