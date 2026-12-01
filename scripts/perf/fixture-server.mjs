import http from "node:http";

const PORT = Number(process.env.FIXTURE_PORT ?? 3041);
const BASE = process.env.FIXTURE_BASE_URL ?? `http://127.0.0.1:${PORT}`;
const SEGMENT_BYTES = 8 * 1024 * 1024;
const SEGMENTS = 20;
const SEGMENT_SECONDS = 7.5;

const media = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:8",
  ...Array.from({ length: SEGMENTS }, (_, index) => `#EXTINF:${SEGMENT_SECONDS},\nseg-${index}.ts`),
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const master = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=3840x1600\n${BASE}/media.m3u8\n`;

const segment = Buffer.alloc(SEGMENT_BYTES, 0x47);
let served = 0;

const server = http.createServer((request, response) => {
  served++;
  const url = new URL(request.url ?? "/", BASE);
  response.setHeader("access-control-allow-origin", "*");
  if (request.method === "POST" && url.pathname === "/resolve") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ url: `${BASE}/master.m3u8`, noReferrer: true }));
    return;
  }
  if (url.pathname === "/master.m3u8") {
    response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
    response.end(master);
    return;
  }
  if (url.pathname === "/media.m3u8") {
    response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
    response.end(media);
    return;
  }
  const segmentMatch = /^\/seg-(\d+)\.ts$/.exec(url.pathname);
  if (segmentMatch) {
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(segment.byteLength) });
    response.end(segment);
    return;
  }
  response.writeHead(404);
  response.end("not found");
});

server.listen(PORT, "0.0.0.0", () => {
  process.stderr.write(`fixture resolver listening on ${BASE} (served ${served})\n`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
