import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = await import("./generated/decrypt-entry.mjs");
const { decryptStreamUrls, capWasmMemory, httpUrl } = entry;

const MASK = (1n << 64n) - 1n;
const PAD_BYTE = 0x5an;
const NONCE_BYTES = 12;

function keystreamFor(nonce) {
  const seed =
    (nonce[0] | (nonce[1] << 8) | (nonce[2] << 16) | (nonce[3] << 24)) ^
    (nonce[4] | (nonce[5] << 8) | (nonce[6] << 16) | (nonce[7] << 24)) ^
    (nonce[8] | (nonce[9] << 8) | (nonce[10] << 16) | (nonce[11] << 24));
  return (offset) => {
    let x = BigInt((seed ^ Math.imul(offset, 0x9e3779b9)) >>> 0);
    for (let k = 0; k < 256; k++) {
      x = ((x ^ PAD_BYTE) & MASK);
      x = ((x << 3n) | (x >> 61n)) & MASK;
    }
    return Number((x >> 24n) & 0xffn) ^ 0x5a;
  };
}

function encrypt(nonce, plaintext) {
  const keystream = keystreamFor(nonce);
  const out = Buffer.allocUnsafe(NONCE_BYTES + plaintext.length);
  for (let i = 0; i < NONCE_BYTES; i++) out[i] = nonce[i];
  for (let i = 0; i < plaintext.length; i++) {
    out[NONCE_BYTES + i] = plaintext[i] ^ keystream(i);
  }
  return out;
}

function plaintextFor(variant) {
  return Buffer.from(
    [
      `https://cdn${variant}.example.org/hls-${variant}/master.m3u8`,
      `https://cdn${variant}.example.org/hls-${variant}/720.m3u8`,
      `https://cdn${variant}.example.org/hls-${variant}/1080.m3u8`,
      "",
    ].join("\n"),
    "utf8",
  );
}

function buildInputs(count) {
  const inputs = [];
  for (let v = 0; v < count; v++) {
    const nonce = Buffer.from([v, v + 1, v + 2, v + 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    inputs.push(encrypt(nonce, plaintextFor(v)).toString("base64"));
  }
  return inputs;
}

function readMeminfo() {
  const text = readFileSync("/proc/meminfo", "utf8");
  return {
    availableMiB: Number(/MemAvailable:\s+(\d+) kB/.exec(text)[1]) / 1024,
  };
}

function readRssMiB() {
  const text = readFileSync("/proc/self/status", "utf8");
  return Number(/VmRSS:\s+(\d+) kB/.exec(text)[1]) / 1024;
}

function percentile(sorted, p) {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i === -1 ? fallback : args[i + 1];
  };
  return {
    impl: get("impl", "worker"),
    levels: get("levels", "1,10,50,100").split(",").map(Number),
    ops: Number(get("ops", 400)),
    warmup: Number(get("warmup", 30)),
    variants: Number(get("variants", 32)),
    out: get("out", `results/decrypt-${get("impl", "worker")}.json`),
  };
}

async function runLevel(decrypt, inputs, concurrency, ops) {
  const latencies = [];
  let errors = 0;
  let issued = 0;
  const startCpu = process.cpuUsage();
  const rss = { idle: readRssMiB(), peak: readRssMiB(), sum: 0, samples: 0 };
  const sampler = setInterval(() => {
    const value = readRssMiB();
    if (value > rss.peak) rss.peak = value;
    rss.sum += value;
    rss.samples++;
  }, 100);
  const startedAt = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const index = issued++;
        if (index >= ops) return;
        const t0 = performance.now();
        try {
          const urls = await decrypt(inputs[index % inputs.length]);
          if (!Array.isArray(urls)) errors++;
        } catch {
          errors++;
        }
        latencies.push(performance.now() - t0);
        if (readMeminfo().availableMiB < 2048) throw new Error("memory guard");
      }
    }),
  ).catch((error) => {
    if (error.message !== "memory guard") throw error;
  });

  const elapsed = (performance.now() - startedAt) / 1000;
  clearInterval(sampler);
  const cpu = process.cpuUsage(startCpu);
  latencies.sort((a, b) => a - b);
  const done = latencies.length;
  return {
    concurrency,
    ops: done,
    requestedOps: ops,
    errors,
    seconds: Number(elapsed.toFixed(3)),
    rps: Number((done / elapsed).toFixed(2)),
    meanMs: Number((latencies.reduce((a, b) => a + b, 0) / done).toFixed(3)),
    p50Ms: Number(percentile(latencies, 50).toFixed(3)),
    p95Ms: Number(percentile(latencies, 95).toFixed(3)),
    p99Ms: Number(percentile(latencies, 99).toFixed(3)),
    maxMs: Number(latencies[done - 1].toFixed(3)),
    cpuSeconds: Number(((cpu.user + cpu.system) / 1e6).toFixed(3)),
    cpuMsPerOp: Number(((cpu.user + cpu.system) / 1e6 / done * 1000).toFixed(3)),
    rssIdleMiB: Number(rss.idle.toFixed(1)),
    rssAvgMiB: Number((rss.sum / Math.max(1, rss.samples)).toFixed(1)),
    rssPeakMiB: Number(rss.peak.toFixed(1)),
  };
}

async function main() {
  const options = parseArgs();
  const raw = readFileSync(path.join(here, "fixture-decryptor.wasm"));
  const t0 = performance.now();
  const capped = capWasmMemory(new Uint8Array(raw));
  const capMs = performance.now() - t0;
  const t1 = performance.now();
  const module_ = await WebAssembly.compile(capped);
  const compileMs = performance.now() - t1;
  if (WebAssembly.Module.imports(module_).length > 0) throw new Error("fixture has imports");

  const inputs = buildInputs(options.variants);
  const results = {
    date: new Date().toISOString(),
    impl: options.impl,
    node: process.version,
    fixtureBytes: raw.length,
    capMs: Number(capMs.toFixed(3)),
    compileMs: Number(compileMs.toFixed(3)),
    warmupOps: options.warmup,
    levels: [],
  };
  let decrypt;
  if (options.impl === "worker") {
    decrypt = (encrypted) => decryptStreamUrls(module_, encrypted);
  } else {
    const imported = await import("../../native/decryptor/index.js");
    const native = imported.default ?? imported;
    native.configure({ threads: 4, queue: 100, deadlineMs: 2000, memoryMiB: 16, modules: 8 });
    const moduleId = await native.compileModule(capped);
    results.engine = native.engineName();
    decrypt = async (encrypted) => {
      const plain = await native.decrypt(moduleId, Buffer.from(encrypted, "base64"), 12);
      return plain.toString("utf8").split("\n").flatMap((url) => httpUrl(url.trim()) ?? []);
    };
  }

  for (let i = 0; i < options.warmup; i++) {
    const urls = await decrypt(inputs[i % inputs.length]);
    if (urls.length !== 3) throw new Error(`fixture decrypt mismatch: ${urls.length} urls`);
  }

  for (const level of options.levels) {
    const available = readMeminfo().availableMiB;
    if (available < 2560) {
      results.levels.push({ concurrency: level, skipped: `MemAvailable ${available.toFixed(0)} MiB` });
      continue;
    }
    const ops = Math.max(options.ops, level);
    process.stderr.write(`impl=${options.impl} C=${level} ops=${ops}...\n`);
    const levelResult = await runLevel(decrypt, inputs, level, ops);
    results.levels.push(levelResult);
    process.stderr.write(JSON.stringify(levelResult) + "\n");
  }

  const outPath = path.join(here, options.out);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(results, null, 2));
  process.stderr.write(`wrote ${outPath}\n`);
}

await main();
