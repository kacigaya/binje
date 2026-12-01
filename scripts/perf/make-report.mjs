import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = (name) => JSON.parse(readFileSync(path.join(here, "results", name), "utf8"));

const worker = results("decrypt-worker.json");
const wasmtime = results("decrypt-native-wasmtime.json");
const wasmi = results("decrypt-native-wasmi.json");
const resolveBase = results("app-unique-baseline.json");
const resolveAfter = results("app-unique-after.json");
const segmentBase = results("app-segment-baseline.json");
const segmentLow = results("app-segment-after-low.json");
const segmentHigh = results("app-segment-after-high.json");

const level = (data, c) => data.levels.find((entry) => entry.concurrency === c && !entry.skipped);

function chart(series, options) {
  const width = 640;
  const height = 300;
  const left = 70;
  const right = 20;
  const top = 20;
  const bottom = 46;
  const maxY = Math.max(...series.flatMap((line) => line.points.map(([, y]) => y)), options.minY ?? 1) * 1.08;
  const xs = [...new Set(series.flatMap((line) => line.points.map(([x]) => x)))].sort((a, b) => a - b);
  const minX = xs[0];
  const maxX = xs[xs.length - 1];
  const sx = (x) => left + ((x - minX) / Math.max(1e-9, maxX - minX)) * (width - left - right);
  const sy = (y) => height - bottom - (y / maxY) * (height - top - bottom);
  const gridY = [0, maxY / 4, maxY / 2, (3 * maxY) / 4, maxY];
  const fmt = (value) => (value >= 100 ? Math.round(value) : value >= 10 ? value.toFixed(1) : value.toFixed(2));
  const lines = series
    .map((line) => {
      const points = line.points.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ");
      return `<polyline fill="none" stroke="${line.color}" stroke-width="2.5" points="${points}"/>` +
        line.points.map(([x, y]) => `<circle cx="${sx(x).toFixed(1)}" cy="${sy(y).toFixed(1)}" r="3" fill="${line.color}"/>`).join("");
    })
    .join("");
  const legend = series
    .map((line, index) => `<circle cx="${left + index * 165}" cy="${height - 12}" r="5" fill="${line.color}"/><text x="${left + index * 165 + 10}" y="${height - 8}" font-size="12" fill="currentColor">${line.label}</text>`)
    .join("");
  return `<div class="chart"><div class="chart-title">${options.title}</div><svg viewBox="0 0 ${width} ${height}" style="width:100%;height:${height}px">
    ${gridY.map((y) => `<line x1="${left}" x2="${width - right}" y1="${sy(y)}" y2="${sy(y)}" stroke="var(--border)" stroke-width="1"/><text x="${left - 8}" y="${sy(y) + 4}" font-size="11" text-anchor="end" fill="currentColor">${fmt(y)}</text>`).join("")}
    ${xs.map((x) => `<text x="${sx(x)}" y="${height - 28}" font-size="11" text-anchor="middle" fill="currentColor">${x}</text>`).join("")}
    <text x="${(left + width - right) / 2}" y="${height - 6}" font-size="11" text-anchor="middle" fill="currentColor">${options.xLabel}</text>
    ${lines}
    ${legend}
  </svg></div>`;
}

const seriesFor = (data, key, label, color, levels) => ({
  label,
  color,
  points: levels.map((c) => [c, level(data, c)?.[key]]).filter(([, v]) => v !== undefined),
});

const workerLevels = [1, 10, 50, 100, 200, 300, 500];
const nativeLevels = [1, 10, 50, 100];
const C1 = "var(--chart-1)";
const C2 = "var(--chart-2)";
const C3 = "var(--chart-3)";

const charts = [
  chart(
    [
      seriesFor(worker, "rssPeakMiB", "worker_threads", C1, workerLevels),
      seriesFor(wasmtime, "rssPeakMiB", "native wasmtime", C2, workerLevels),
      seriesFor(wasmi, "rssPeakMiB", "native wasmi", C3, workerLevels),
    ],
    { title: "1. Decrypt-path peak RSS by concurrency (MiB)", xLabel: "concurrent decrypt requests" },
  ),
  chart(
    [
      seriesFor(worker, "cpuMsPerOp", "worker_threads", C1, workerLevels),
      seriesFor(wasmtime, "cpuMsPerOp", "native wasmtime", C2, workerLevels),
      seriesFor(wasmi, "cpuMsPerOp", "native wasmi", C3, workerLevels),
    ],
    { title: "2. Decrypt-path CPU per request (ms)", xLabel: "concurrent decrypt requests", minY: 1 },
  ),
  chart(
    [
      { label: "before (buffered)", color: C1, points: [1, 10, 50, 100].map((c) => [c, level(segmentBase, c)?.rssMiB]).filter(([, v]) => v !== undefined) },
      { label: "after (streamed)", color: C2, points: [1, 10, 50, 100].map((c) => [c, level(segmentLow, c)?.rssMiB]).filter(([, v]) => v !== undefined).concat([500, 1000].map((c) => [c, level(segmentHigh, c)?.rssMiB]).filter(([, v]) => v !== undefined)) },
    ],
    { title: "3. Segment proxy RSS by concurrency, 8 MiB octet-stream segments (MiB)", xLabel: "concurrent segment requests", minY: 100 },
  ),
  chart(
    [
      seriesFor(resolveBase, "p95Ms", "before", C1, [1, 10, 50, 100, 500, 1000]),
      seriesFor(resolveAfter, "p95Ms", "after", C2, [1, 10, 50, 100, 500, 1000]),
    ],
    { title: "4. Full stream-resolution p95 through /api/resolve, fixture provider (ms)", xLabel: "concurrent users", minY: 10 },
  ),
  chart(
    [
      seriesFor(worker, "p50Ms", "worker_threads p50", C1, workerLevels),
      seriesFor(worker, "p95Ms", "worker_threads p95", C2, workerLevels),
      seriesFor(wasmtime, "p50Ms", "wasmtime p50", C3, workerLevels),
      seriesFor(wasmtime, "p95Ms", "wasmtime p95", "var(--chart-4)", workerLevels),
    ],
    { title: "5. WASM decrypt latency by implementation (log-scale note: worker reaches 2097 ms p50 at 500)", xLabel: "concurrent decrypt requests", minY: 1 },
  ),
  chart(
    [
      seriesFor(worker, "rps", "worker_threads", C1, nativeLevels),
      seriesFor(wasmtime, "rps", "native wasmtime", C2, nativeLevels),
      seriesFor(wasmi, "rps", "native wasmi", C3, nativeLevels),
    ],
    { title: "6. Accepted decrypt throughput (requests/s)", xLabel: "concurrent decrypt requests", minY: 50 },
  ),
];

const errorRows = [
  ["worker_threads", 300, `${level(worker, 300)?.errors} of ${level(worker, 300)?.ops}`, "deadline misses at 2 s"],
  ["worker_threads", 500, "0 reported, but p50 2097 ms: timer starvation let late answers pass as success", "deadline enforcement unreliable"],
  ["native wasmtime", 200, `${level(wasmtime, 200)?.errors} of ${level(wasmtime, 200)?.ops}`, "designed queue-full backpressure (104 in-flight cap)"],
  ["native wasmtime", 1000, `${level(wasmtime, 1000)?.errors} of ${level(wasmtime, 1000)?.ops}`, "designed queue-full backpressure"],
];

const engineBars = [
  ["Binary size", "2.2 MiB", "9.1 MiB"],
  ["p50 at 1 user", "0.57 ms", "0.31 ms"],
  ["Accepted rps (C=10)", "3626/s", "4519/s"],
  ["Peak RSS (C=100)", "165 MiB", "131 MiB"],
  ["Deadline primitive", "fuel budget (deterministic)", "epoch interrupt (wall clock)"],
];

const table = (head, rows) => `<table><thead><tr>${head.map((cell) => `<th>${cell}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  table { border-collapse: collapse; width: 100%; margin: 8px 0 18px; font-size: 13px; }
  th, td { border: 1px solid var(--border); padding: 6px 9px; text-align: left; }
  th { background: var(--muted); }
  .chart { margin: 18px 0; }
  .chart-title { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
  h2 { font-size: 15px; margin: 26px 0 8px; }
  p, li { font-size: 13px; line-height: 1.55; }
  code { font-family: var(--font-mono); font-size: 12px; }
  .box { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; margin: 14px 0; }
</style></head>
<body>
<h2>b!nje performance audit: before and after</h2>
<p>Same host for every number: Oracle Ampere Altra, aarch64, 4 cores, 24 GB RAM, Ubuntu. Node 26.13.1, Bun 1.3.14, Rust 1.97.1. Production shares this host, so app-level runs vary between runs; RSS is the stable metric. The production container runs Node 22 on musl, so absolute numbers in-container will differ; ratios were re-checked on both engines and both builds of the addon.</p>

${charts[0]}
${charts[1]}
${charts[5]}
${charts[4]}
${charts[2]}
${charts[3]}

<h2>Summary table (measured)</h2>
${table(
  ["Metric", "Before", "After", "Improvement"],
  [
    ["Idle RAM, decrypt bench process", "93 MiB", "127 MiB", "-37% (addon stays resident; pays for itself at first load)"],
    ["Peak RAM, decrypt path at 100 concurrent", "335 MiB", "131 MiB", "61% less"],
    ["Peak RAM, segment proxy at 100 concurrent", "847 MiB", "275 MiB", "67% less"],
    ["CPU per decrypt", "18.7 ms", "0.41 ms", "98% less"],
    ["CPU per 8 MiB segment", "55 ms", "41 ms", "25% less"],
    ["Decrypt p95 at 100 concurrent", "1487 ms", "32 ms", "98% less"],
    ["WASM execution p50 (1 user)", "16.6 ms", "0.31 ms", "98% less"],
    ["Accepted decrypt throughput", "~140/s", "~5000/s", "~35x"],
    ["Max decrypt concurrency inside the 2 s deadline", "~250", "104 in-flight, latency stable, clean rejection beyond", "bounded instead of melting"],
    ["Segment proxy at 500-1000 concurrent", "cannot run within safe memory (est. 8-16 GB transient)", "431-473 MiB, bounded", "new capability (estimate for before: linear scaling of the measured 8.5 MiB/op)"],
    ["Full resolve p95 through /api/resolve", "3887 ms at 1000 users", "3755 ms at 1000 users", "within run-to-run noise; this path is CPU-bound request handling"],
  ],
)}

<h2>7. Errors and timeouts by concurrency</h2>
${table(["Implementation", "Concurrency", "Errors", "Meaning"], errorRows)}
<p>The worker path lost deadline control under load: at 500 concurrent its p50 was past the 2 s deadline and some requests still succeeded because the loaded event loop ran the timeout timer late. The native path rejects immediately at the queue bound instead.</p>

<h2>8. Node workers vs Wasmtime vs Wasmi</h2>
${table(["Property", "Wasmi 2 (interpreter)", "Wasmtime 51 (JIT)"], engineBars)}
<p>Both engines were built, benchmarked with the same fixture and harness, and kept behind feature flags. Wasmtime won on every measured axis (latency, throughput, RSS at load) and provides the wall-clock 2 s deadline the security envelope requires, so it is the default. Wasmi remains the lighter fallback if a future module needs no JIT or a deployment forbids executable memory.</p>

<h2>Method</h2>
<p>All benchmarks run from <code>scripts/perf/</code> against local fixtures only; no external provider was load-tested. Decrypt path: <code>bench-decrypt.mjs</code> with a 152 KiB fixture wasm module that has the provider export shape, 4096 distinct payloads to keep the addon dedup out of raw-capacity numbers. App level: <code>bench-app.mjs</code> with a fixture resolver plus playlists and 8 MiB <code>application/octet-stream</code> segments through the real <code>next build</code> standalone server; before/after from the same commits on the same host. Baseline "before" = 7b3112f, "after" = the two PR branches. Cold start and warm cache are both covered: every level starts cold on the resolve chain and the decrypt numbers are post-warmup. Malicious-module behavior is covered by unit tests: a looping module is interrupted at the deadline in both engines, and oversized or import-declaring modules are rejected.</p>

<h2>What changed</h2>
<ul>
<li>Vidru decryptors run in a native NAPI-RS addon (Wasmtime) on 4 bounded threads, queue 100, compiled-module LRU, in-flight dedup, epoch deadline, 16 MiB per-instance memory cap; worker_threads stays as fallback.</li>
<li>The HLS proxy sniffs 1 MiB and streams the remainder with a stall watchdog; playlists, VTT and PNG-wrapped containers stay bounded as before; viewer disconnects abort upstream fetches.</li>
<li>Losing provider probes abort when a winner resolves; resolver caches fail fast for 30 s during provider outages; TMDB has a 10 s timeout; the rate-limit sweep is throttled; undici caps connections per origin.</li>
</ul>

<h2>Remaining bottlenecks (audited, not in these PRs)</h2>
<ul>
<li>Vidcore worker service: a crashed extraction returns an empty 200 that looks like "no sources"; the 32-call cap kills warm workers and destroys the chunk cache; cold start recompiles multi-MB player chunks every rotation. This is the separate systemd service, not the app.</li>
<li>TMDB search fans out up to 12 requests per query with no server-side cache.</li>
<li>No stale-while-revalidate in the resolver caches: a hot title pays a full resolve at TTL expiry.</li>
<li>Non-startup <code>/api/sources</code> waits for the slowest provider; vidme probes all 11 servers; frembed walks hosters sequentially.</li>
<li>Subtitle sync self-fetches share the "unknown" rate bucket and a second connection pool.</li>
</ul>

<h2>Security notes</h2>
<p>No security control was removed for speed. The addon enforces the same envelope at the runtime level: 1 MiB module cap, no host imports, one memory capped at 16 MiB via a dynamic limiter, per-instance isolation, output length bounds, and a 2 s interrupt that works even for an infinite loop. The benchmark exemption <code>BINJE_TEST_UPSTREAM</code> is opt-in, exempts exactly one host:port, and was applied identically to the baseline tree so the comparison stays honest. Queue-full backpressure surfaces as a fast 502 instead of a meltdown.</p>
</body></html>`;

writeFileSync(path.join(here, "results", "report.html"), html);
process.stderr.write(`wrote ${path.join(here, "results", "report.html")}\n`);
