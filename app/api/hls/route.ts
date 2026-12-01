import { NextRequest, NextResponse } from "next/server";
import { allowCastHost, isValidCastToken } from "@/lib/cast-token";
import { allowStreamHost, isAllowedStreamHost, streamReferer } from "@/lib/hls-hosts";
import { getTargetUrl, isSafeHost, safeFetch } from "@/lib/safe-fetch";
import { API_CSP } from "@/lib/security-headers";
import { srtToVtt } from "@/lib/srt";
import { unwrapTransportStream } from "@/lib/transport-stream";

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 12000;
function fetchTimeoutMs(): number {
  const value = Number(process.env.BINJE_FETCH_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 100 ? value : FETCH_TIMEOUT_MS;
}
// Signed segment URLs have stable bytes; playlists can change, so cache them only briefly.
const SEGMENT_CACHE_CONTROL = "public, max-age=3600, immutable";
const PLAYLIST_CACHE_CONTROL = "public, max-age=30";
// Sniff bounded text/image bodies for disguised segments or playlists; stream larger bodies through.
// Only the first mebibyte is inspected; materialized playlists, subtitles and PNG containers
// stay bounded by the hard cap below.
const SNIFF_PREFIX_BYTES = 1024 * 1024;
const MAX_SNIFF_BYTES = 32 * 1024 * 1024;
// A streamed upstream must keep producing or the proxy aborts it.
const STREAM_STALL_MS = 20_000;
function streamStallMs(): number {
  const value = Number(process.env.BINJE_STREAM_STALL_MS);
  return Number.isFinite(value) && value >= 100 ? value : STREAM_STALL_MS;
}
// A client that stops reading must not hold an upstream connection forever.
const CONSUMER_IDLE_MS = 30_000;
function consumerIdleMs(): number {
  const value = Number(process.env.BINJE_CONSUMER_IDLE_MS);
  return Number.isFinite(value) && value >= 100 ? value : CONSUMER_IDLE_MS;
}
// Feature-length SRT files are a few hundred KB.
const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;

function proxyError(error: string, status: number, headers: Headers) {
  const responseHeaders = new Headers(headers);
  for (const header of ["accept-ranges", "content-length", "content-range", "content-type"]) {
    responseHeaders.delete(header);
  }
  responseHeaders.set("cache-control", "no-store");
  return NextResponse.json({ error }, { status, headers: responseHeaders });
}

function proxiedUrl(
  url: string | URL,
  requestUrl: string,
  castToken: string | null,
  parentUrl: URL,
  referer?: string,
) {
  allowStreamHost(url, referer);
  if (castToken && !allowCastHost(castToken, new URL(requestUrl).host, parentUrl.host, new URL(url).host)) {
    throw new Error("Invalid Cast target.");
  }
  const proxyUrl = new URL("/api/hls", requestUrl);
  proxyUrl.searchParams.set("url", String(url));
  if (castToken) proxyUrl.searchParams.set("castToken", castToken);
  return `${proxyUrl.pathname}${proxyUrl.search}`;
}

function rewritePlaylist(
  text: string,
  targetUrl: URL,
  requestUrl: string,
  castToken: string | null,
  referer?: string,
) {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          return `URI="${proxiedUrl(new URL(uri, targetUrl), requestUrl, castToken, targetUrl, referer)}"`;
        });
      }
      return proxiedUrl(new URL(trimmed, targetUrl), requestUrl, castToken, targetUrl, referer);
    })
    .join("\n");
}

// Bound chunked reads independently of content-length and enforce a body deadline.
// The fetch timeout ends at headers; return null when either body limit is exceeded.
async function readBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel();
  }, fetchTimeoutMs());
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return null;
      if (done) {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type SniffedBody = {
  bytes: Uint8Array<ArrayBuffer>;
  done: boolean;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
};

// Each sniffed read carries the upstream deadline; a trickling upstream cannot outlive it.
async function readWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
  deadlineAt: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    controller.abort();
    throw new Error("Upstream read timed out.");
  }
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Upstream read timed out."));
    }, remaining);
  });
  try {
    return (await Promise.race([reader.read(), deadline])) as ReadableStreamReadResult<Uint8Array>;
  } finally {
    clearTimeout(timer!);
  }
}

// Read up to limit bytes while keeping the reader open for the streamed remainder.
async function readPrefix(
  response: Response,
  limit: number,
  controller: AbortController,
  deadlineAt: number,
): Promise<SniffedBody | null> {
  const body = response.body;
  if (!body) return { bytes: new Uint8Array(), done: true, reader: null };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await readWithDeadline(reader, controller, deadlineAt);
      if (done) return { bytes: concatenate(chunks, size), done: true, reader };
      chunks.push(value);
      size += value.byteLength;
      if (size >= limit) return { bytes: concatenate(chunks, size), done: false, reader };
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

// Drain the remainder of a partly read body, bounded by limit.
async function readRest(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  controller: AbortController,
  deadlineAt: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await readWithDeadline(reader, controller, deadlineAt);
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
    }
  } catch {
    return null;
  }
  return concatenate(chunks, size);
}

function concatenate(chunks: Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// Serve the sniffed prefix and stream the upstream remainder without further buffering.
// The shared abort controller stops a stalled upstream; the client signal stops abandoned ones.
function replayAndStream(
  controller: AbortController,
  prefix: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), streamStallMs());
  };
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(), consumerIdleMs());
  };
  const clearTimers = () => {
    clearTimeout(stallTimer);
    clearTimeout(idleTimer);
  };
  return new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(prefix);
      armIdleTimer();
    },
    async pull(stream) {
      clearTimeout(idleTimer);
      armStallTimer();
      try {
        const { done, value } = await reader.read();
        clearTimeout(stallTimer);
        if (done) {
          stream.close();
          return;
        }
        stream.enqueue(value);
        armIdleTimer();
      } catch (error) {
        clearTimers();
        stream.error(error);
      }
    },
    cancel() {
      clearTimers();
      controller.abort();
      void reader.cancel().catch(() => {});
    },
  });
}

function getCastCorsHeaders(request: NextRequest, castToken: string | null) {  const target = getTargetUrl(request.nextUrl.searchParams.get("url"));
  if (!target || !castToken || !isValidCastToken(castToken, request.nextUrl.host, target.host)) return null;
  const origin = request.headers.get("origin");
  if (!origin) return new Headers();

  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  } catch {
    return null;
  }

  return new Headers({
    "access-control-allow-origin": origin,
    "access-control-expose-headers":
      "accept-ranges, content-length, content-range, content-type",
    vary: "Origin",
  });
}

export function OPTIONS(request: NextRequest) {
  const targetUrl = getTargetUrl(request.nextUrl.searchParams.get("url"));
  const castToken = request.nextUrl.searchParams.get("castToken");
  const headers = getCastCorsHeaders(request, castToken);
  if (!targetUrl || !isAllowedStreamHost(targetUrl) || !headers) {
    return new NextResponse(null, { status: 403, headers: {
      "content-security-policy": API_CSP,
      "x-content-type-options": "nosniff",
    } });
  }

  headers.set("content-security-policy", API_CSP);
  headers.set("x-content-type-options", "nosniff");
  headers.set("access-control-allow-methods", "GET, OPTIONS");
  headers.set("access-control-allow-headers", "Accept-Encoding, Content-Type, Range");
  headers.set("access-control-max-age", "300");
  return new NextResponse(null, { status: 204, headers });
}

export async function GET(request: NextRequest) {
  const responseHeaders = new Headers({
    "content-security-policy": API_CSP,
    "x-content-type-options": "nosniff",
  });
  const targetUrl = getTargetUrl(request.nextUrl.searchParams.get("url"));
  const castToken = request.nextUrl.searchParams.get("castToken");
  const castHeaders = getCastCorsHeaders(request, castToken);
  if (castToken && !castHeaders) {
    return proxyError("Invalid Cast token.", 403, responseHeaders);
  }
  if (!targetUrl) return proxyError("Invalid HLS URL.", 400, responseHeaders);
  if (!isAllowedStreamHost(targetUrl) || !(await isSafeHost(targetUrl))) {
    return proxyError("Target host is not allowed.", 403, responseHeaders);
  }

  const referer = streamReferer(targetUrl);
  const headers = new Headers({
    accept: request.headers.get("accept") ?? "*/*",
    "user-agent": request.headers.get("user-agent") ?? BROWSER_USER_AGENT,
  });
  if (referer) {
    headers.set("origin", new URL(referer).origin);
    headers.set("referer", referer);
  }
  // SRT is converted whole, so its requests never ask upstream for a range.
  const srt = request.nextUrl.searchParams.get("format") === "srt";
  const range = srt ? null : request.headers.get("range");
  if (range) headers.set("range", range);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), fetchTimeoutMs());
  // Viewer disconnects (seek, stop, tab close) propagate upstream so orphaned segment
  // fetches stop instead of counting against CDN limits for this host.
  const fetchSignal = AbortSignal.any([request.signal, controller.signal]);

  let response: Response;
  let finalUrl: URL;
  try {
    ({ response, finalUrl } = await safeFetch(targetUrl, {
      cache: "no-store",
      headers,
      signal: fetchSignal,
    }));
  } catch {
    return proxyError("Upstream request failed.", 502, responseHeaders);
  } finally {
    clearTimeout(timeout);
  }

  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (castToken && !allowCastHost(castToken, request.nextUrl.host, targetUrl.host, finalUrl.host)) {
    await response.body?.cancel();
    return proxyError("Invalid Cast token.", 403, responseHeaders);
  }
  if (["text/html", "application/xhtml+xml", "image/svg+xml"].includes(contentType)) {
    await response.body?.cancel();
    return proxyError("Upstream request failed.", 502, responseHeaders);
  }
  if (!response.ok) {
    await response.body?.cancel();
    return proxyError("Upstream request failed.", 502, responseHeaders);
  }
  if (castHeaders) {
    for (const [key, value] of castHeaders) responseHeaders.set(key, value);
  }
  // format=srt requests conversion to WebVTT for <track> and Cast.
  if (srt) {
    const bytes = await readBytes(response, MAX_SUBTITLE_BYTES);
    if (bytes === null) {
      return proxyError("Upstream request failed.", 502, responseHeaders);
    }
    responseHeaders.set("content-type", "text/vtt; charset=utf-8");
    responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
    return new NextResponse(srtToVtt(new TextDecoder().decode(bytes)), { headers: responseHeaders });
  }
  for (const header of ["accept-ranges", "content-length", "content-range", "content-type"]) {
    const value = response.headers.get(header);
    if (value) responseHeaders.set(header, value);
  }

  // Upstream MIME types can disguise playlists as HTML or segments as images; inspect their bytes.
  const expectsPlaylist = contentType.includes("mpegurl") || /\.(?:m3u8|txt)$/i.test(finalUrl.pathname);
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  const allowedMedia = /^(?:video|audio)\/[a-z0-9.+-]+$/.test(contentType) || [
    "application/octet-stream", "application/vnd.apple.mpegurl", "application/x-mpegurl",
    "application/dash+xml", "text/vtt",
  ].includes(contentType);
  const sniff =
    response.ok &&
    (!range || response.status === 200) &&
    contentLength <= MAX_SNIFF_BYTES &&
    (expectsPlaylist || !contentType || contentType === "application/octet-stream" || /^(?:text|image)\/|javascript|json/i.test(contentType));
  if (sniff) {
    // One deadline covers the whole sniff, not each read: a body that trickles
    // one small chunk at a time cannot outlast it either.
    const deadlineAt = Date.now() + fetchTimeoutMs();
    const sniffed = await readPrefix(response, SNIFF_PREFIX_BYTES, controller, deadlineAt);
    if (!sniffed) {
      return proxyError("Upstream request failed.", 502, responseHeaders);
    }
    const text = new TextDecoder().decode(sniffed.bytes.subarray(0, 512)).replace(/^\uFEFF/, "").trimStart();

    if (text.startsWith("#EXTM3U")) {
      let whole = sniffed.bytes;
      if (!sniffed.done) {
        const rest = sniffed.reader && await readRest(sniffed.reader, MAX_SNIFF_BYTES - sniffed.bytes.byteLength, controller, deadlineAt);
        if (!rest) {
          return proxyError("Upstream request failed.", 502, responseHeaders);
        }
        whole = concatenate([sniffed.bytes, rest], sniffed.bytes.byteLength + rest.byteLength);
      }
      responseHeaders.set("content-type", "application/vnd.apple.mpegurl");
      responseHeaders.set("cache-control", castToken ? "no-store" : PLAYLIST_CACHE_CONTROL);
      responseHeaders.delete("content-length");
      try {
        return new NextResponse(
          rewritePlaylist(new TextDecoder().decode(whole), finalUrl, request.nextUrl.href, castToken, referer),
          { status: response.status, headers: responseHeaders },
        );
      } catch {
        return proxyError("Invalid upstream playlist.", 502, responseHeaders);
      }
    }

    const pngContainer = sniffed.bytes[0] === 0x89 && sniffed.bytes[1] === 0x50;

    if (sniffed.done || pngContainer) {
      let whole = sniffed.bytes;
      if (!sniffed.done) {
        const rest = sniffed.reader && await readRest(sniffed.reader, MAX_SNIFF_BYTES - sniffed.bytes.byteLength, controller, deadlineAt);
        if (!rest) {
          return proxyError("Upstream request failed.", 502, responseHeaders);
        }
        whole = concatenate([sniffed.bytes, rest], sniffed.bytes.byteLength + rest.byteLength);
      }
      const segment = unwrapTransportStream(whole);
      if (segment) {
        responseHeaders.set("content-type", "video/mp2t");
        responseHeaders.set("content-length", String(segment.byteLength));
        responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
        return new NextResponse(segment, { status: response.status, headers: responseHeaders });
      }
      if (!contentType && /^WEBVTT(?:\s|$)/.test(text)) {
        responseHeaders.set("content-type", "text/vtt");
        responseHeaders.delete("content-length");
        responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
        return new NextResponse(whole, { status: response.status, headers: responseHeaders });
      }
      // Never serve an upstream HTML page from this origin.
      if (expectsPlaylist || !allowedMedia || /^(?:<!doctype\b|<!--|<\?xml\b|<(?:html|head|body|script|iframe|svg)\b)/i.test(text)) {
        return proxyError("Invalid upstream media.", 502, responseHeaders);
      }
      responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
      return new NextResponse(whole, { status: response.status, headers: responseHeaders });
    }

    const segment = unwrapTransportStream(sniffed.bytes);
    if (segment) {
      responseHeaders.set("content-type", "video/mp2t");
      if (segment.byteOffset > 0) responseHeaders.delete("content-length");
      responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
      return new NextResponse(
        replayAndStream(controller, segment, sniffed.reader ?? response.body!.getReader()),
        { status: response.status, headers: responseHeaders },
      );
    }
    if (!contentType && /^WEBVTT(?:\s|$)/.test(text)) {
      const rest = sniffed.reader && await readRest(sniffed.reader, MAX_SNIFF_BYTES - sniffed.bytes.byteLength, controller, deadlineAt);
      if (!rest) {
        return proxyError("Upstream request failed.", 502, responseHeaders);
      }
      responseHeaders.set("content-type", "text/vtt");
      responseHeaders.delete("content-length");
      responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
      return new NextResponse(
        concatenate([sniffed.bytes, rest], sniffed.bytes.byteLength + rest.byteLength),
        { status: response.status, headers: responseHeaders },
      );
    }
    // Never serve an upstream HTML page from this origin.
    if (expectsPlaylist || !allowedMedia || /^(?:<!doctype\b|<!--|<\?xml\b|<(?:html|head|body|script|iframe|svg)\b)/i.test(text)) {
      await sniffed.reader?.cancel().catch(() => {});
      return proxyError("Invalid upstream media.", 502, responseHeaders);
    }
    responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
    return new NextResponse(
      replayAndStream(controller, sniffed.bytes, sniffed.reader ?? response.body!.getReader()),
      { status: response.status, headers: responseHeaders },
    );
  }

  if (!allowedMedia) {
    await response.body?.cancel();
    return proxyError("Invalid upstream media.", 502, responseHeaders);
  }

  // Never cache upstream errors under segment URLs.
  if (response.status === 200 || response.status === 206) {
    responseHeaders.set("cache-control", castToken ? "no-store" : SEGMENT_CACHE_CONTROL);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    return new NextResponse(null, { status: response.status, headers: responseHeaders });
  }
  return new NextResponse(replayAndStream(controller, new Uint8Array(0), reader), {
    status: response.status,
    headers: responseHeaders,
  });
}
