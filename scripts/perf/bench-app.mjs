import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "../..");

const args = process.argv.slice(2);
const get = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};
const levels = get("levels", "1,10,50,100,500,1000").split(",").map(Number);
const opsPerLevel = Number(get("ops", 300));
const mode = get("mode", "unique");
const out = get("out", `results/app-${mode}.json`);
const port = Number(get("port", 3210));
const fixturePort = Number(get("fixture-port", 3041));

function readRssMiB(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(/VmRSS:\s+(\d+) kB/.exec(status)[1]) / 1024;
}

function readCpuSeconds(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.substring(stat.lastIndexOf(") ") + 2).split(" ");
  return (Number(fields[11]) + Number(fields[12])) / 100;
}

function waitForHttp(url, timeoutMs) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      fetch(url, { signal: AbortSignal.timeout(2000) })
        .then(() => resolve())
        .catch(() => {
          if (Date.now() - startedAt > timeoutMs) return reject(new Error(`timeout waiting for ${url}`));
          setTimeout(attempt, 250);
        });
    };
    attempt();
  });
}

function percentile(sorted, p) {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

async function runLevel(base, level, ops, titlesSeen) {
  const latencies = [];
  let ok = 0;
  let errors = 0;
  let issued = 0;

  const startedAt = performance.now();
  const elapsed = () => (performance.now() - startedAt) / 1000;
  const segmentMode = mode === "segment";

  await Promise.all(
    Array.from({ length: level }, async () => {
      for (;;) {
        const index = issued++;
        if (index >= ops) return;
        let title;
        if (segmentMode) {
          title = `http://127.0.0.1:${fixturePort}/seg-${index % 20}.ts`;
        } else if (mode === "unique") {
          title = titlesSeen.n++;
        } else {
          title = titlesSeen.n++ % 20;
        }
        const ip = `198.51.${Math.floor(index / 250) % 250}.${(index % 250) + 1}`;
        const target = segmentMode
          ? `${base}/api/hls?url=${encodeURIComponent(title)}`
          : `${base}/api/resolve?source=vidcore&type=movie&id=${title}&title=t&year=2020`;
        const t0 = performance.now();
        try {
          const response = await fetch(target, {
            headers: { "x-forwarded-for": ip },
            signal: AbortSignal.timeout(30_000),
          });
          const body = await response.arrayBuffer();
          latencies.push(performance.now() - t0);
          if (response.status !== 200) {
            errors++;
          } else if (segmentMode) {
            if (body.byteLength === 8 * 1024 * 1024) ok++;
            else errors++;
          } else {
            const json = JSON.parse(new TextDecoder().decode(body));
            if (json.url) ok++;
            else errors++;
          }
        } catch {
          latencies.push(performance.now() - t0);
          errors++;
        }
      }
    }),
  );

  latencies.sort((a, b) => a - b);
  const done = latencies.length;
  return {
    concurrency: level,
    ops: done,
    ok,
    errors,
    seconds: Number(elapsed().toFixed(3)),
    rps: Number((done / elapsed()).toFixed(2)),
    meanMs: Number((latencies.reduce((a, b) => a + b, 0) / done).toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(1)),
    p95Ms: Number(percentile(latencies, 95).toFixed(1)),
    p99Ms: Number(percentile(latencies, 99).toFixed(1)),
    maxMs: Number(latencies[done - 1].toFixed(1)),
  };
}

async function main() {
  if (!existsSync(path.join(appRoot, ".next/standalone/server.js"))) {
    throw new Error("Build the app first: bun run build");
  }
  const fixtureBase = `http://127.0.0.1:${fixturePort}`;
  const fixture = spawn(process.execPath, [path.join(here, "fixture-server.mjs")], {
    env: { ...process.env, FIXTURE_PORT: String(fixturePort), FIXTURE_BASE_URL: fixtureBase },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const server = spawn(process.execPath, [path.join(appRoot, ".next/standalone/server.js")], {
    cwd: appRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      VIDCORE_RESOLVER_URL: `${fixtureBase}/`,
      VIDCORE_RESOLVER_TOKEN: "bench",
      BINJE_TEST_UPSTREAM: `127.0.0.1:${fixturePort}`,
      NODE_ENV: "production",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });

  try {
    await waitForHttp(`${fixtureBase}/master.m3u8`, 10_000);
    await waitForHttp(`http://127.0.0.1:${port}/api/resolve?source=vidcore&type=movie&id=1&title=t&year=2020`, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const results = {
      date: new Date().toISOString(),
      mode,
      node: process.version,
      levels: [],
    };

    const rssIdle = readRssMiB(server.pid);
    const cpuIdle = readCpuSeconds(server.pid);
    let cpuPrevious = cpuIdle;
    let rssPeak = rssIdle;

    for (const level of levels) {
      const availableMiB = Number(/MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024;
      const guardMiB = Number(get("guard-per-op-mib", mode === "segment" ? 18 : 2));
      if (level * guardMiB > availableMiB * 0.5) {
        results.levels.push({ concurrency: level, skipped: `MemAvailable ${availableMiB.toFixed(0)} MiB, guard ${guardMiB} MiB/op` });
        continue;
      }
      const titles = { n: mode === "unique" ? 1000 : 0 };
      const ops = Math.max(opsPerLevel, level);
      process.stderr.write(`app level C=${level} ops=${ops} mode=${mode}...\n`);
      const levelResult = await runLevel(`http://127.0.0.1:${port}`, level, ops, titles);
      const rss = readRssMiB(server.pid);
      const cpu = readCpuSeconds(server.pid);
      rssPeak = Math.max(rssPeak, rss);
      levelResult.rssMiB = Number(rss.toFixed(1));
      levelResult.cpuSeconds = Number((cpu - cpuPrevious).toFixed(2));
      levelResult.cpuMsPerOp = Number(((cpu - cpuPrevious) * 1000 / levelResult.ops).toFixed(2));
      cpuPrevious = cpu;
      results.levels.push(levelResult);
      process.stderr.write(JSON.stringify(levelResult) + "\n");
    }

    results.rssIdleMiB = Number(rssIdle.toFixed(1));
    results.rssPeakMiB = Number(rssPeak.toFixed(1));
    results.cpuIdleSeconds = Number(cpuIdle.toFixed(2));

    const outPath = path.join(here, out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(results, null, 2));
    process.stderr.write(`wrote ${outPath}\n`);
  } finally {
    server.kill("SIGTERM");
    fixture.kill("SIGTERM");
    setTimeout(() => {
      server.kill("SIGKILL");
      fixture.kill("SIGKILL");
    }, 3000).unref();
  }
}

await main();
