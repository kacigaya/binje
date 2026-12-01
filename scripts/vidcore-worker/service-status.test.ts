import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const PORT = Number(process.env.BINJE_TEST_VIDCORE_PORT || 3141);
const TOKEN = "test-token-0123456789abcdef-0123456789";
const WORKER_DIR = join(import.meta.dir, ".test-fixture");
const BUILD_DIR = join(import.meta.dir, ".test-build");
const SERVICE = join(BUILD_DIR, "service.mjs");

// The sandboxed child needs bwrap; runners without it skip this suite.
const nodeCandidates = [process.env.BINJE_TEST_NODE, "/opt/binje-vidcore-runtime/node/bin/node", "node"];
const nodeBin = nodeCandidates.find((candidate) => candidate && (candidate === "node" || existsSync(candidate)));
const runnable = Boolean(nodeBin) && existsSync("/usr/bin/bwrap");

const FAKE_WORKER = `
import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
const emit = (data) => process.stdout.write(JSON.stringify(data) + "\\n");
let seen = false;
let hang = false;
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.kind === "stop") {
    if (!hang) emit({ kind: "done" });
    return;
  }
  if (message.kind !== "resolve") return;
  if (message.id === "2") {
    process.exit(1);
  } else if (message.id === "3") {
    for (let i = 0; i < 12; i++) emit({ kind: "candidate", url: "https://c.test/" + i + "/master.m3u8" });
  } else if (message.id === "4") {
    hang = true;
    return;
  } else if (message.id === "6") {
    emit({ kind: "done" });
    return;
  } else if (message.id === "9") {
    emit({ kind: "done", failed: true });
    return;
  } else if (message.id === "7" || message.id === "8") {
    const count = message.id === "7" ? 49 : 48;
    for (let i = 0; i < count; i++) emit({ kind: "fetch", id: i + 1, url: "https://example.invalid/x", method: "GET" });
  } else if (message.id === "5" && seen) {
    emit({ kind: "candidate", url: "https://warm.test/warm/master.m3u8" });
  } else {
    emit({ kind: "candidate", url: "https://c.test/ok/master.m3u8" });
  }
  seen = true;
  emit({ kind: "done" });
});
`;

let service: ReturnType<typeof spawn> | undefined;

function request(id: string, Authorization = `Bearer ${TOKEN}`): Promise<{ status: number; body: string }> {
  return fetch(`http://127.0.0.1:${PORT}/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: Authorization },
    body: JSON.stringify({ type: "movie", id }),
    signal: AbortSignal.timeout(4000),
  }).then(async (response) => ({ status: response.status, body: await response.text() }));
}

async function waitForService() {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await request("9", "Bearer wrong-token-000000000000000000000000");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("Service did not start.");
}

describe.skipIf(!runnable)("resolver service failure statuses", () => {
  beforeAll(() => {
    mkdirSync(WORKER_DIR, { recursive: true });
    writeFileSync(join(WORKER_DIR, "worker.mjs"), FAKE_WORKER);
    mkdirSync(BUILD_DIR, { recursive: true });
    execSync(`bun build --target=node --packages=external ${join(import.meta.dir, "service.ts")} --outfile ${SERVICE}`);
    service = spawn(nodeBin!, [SERVICE], {
      cwd: import.meta.dir,
      env: {
        ...process.env,
        VIDCORE_RESOLVER_TOKEN: TOKEN,
        VIDCORE_RESOLVER_PORT: String(PORT),
        VIDCORE_RESOLVER_HOST: "127.0.0.1",
        VIDCORE_WORKER_DIR: WORKER_DIR,
        VIDCORE_EXTRACT_TIMEOUT_MS: "300",
      },
      stdio: ["ignore", "ignore", "inherit"],
    });
    return waitForService();
  });

  afterAll(() => {
    service?.kill("SIGKILL");
    rmSync(BUILD_DIR, { recursive: true, force: true });
    rmSync(WORKER_DIR, { recursive: true, force: true });
  });

  test("rejects requests without a valid token", async () => {
    const response = await request("1", "Bearer wrong-token-000000000000000000000000");
    expect(response.status).toBe(401);
  });

  test("answers 200 with candidates from a healthy worker", async () => {
    const response = await request("1");
    expect(response.status).toBe(200);
    expect(response.body).toContain("https://c.test/ok/master.m3u8");
  });

  test("answers 502 when the worker dies mid-job instead of an empty 200", async () => {
    const response = await request("2");
    expect(response.status).toBe(502);
    expect(response.body).toBe("");
  });

  test("reuses a warm worker across jobs", async () => {
    await request("5");
    const warm = await request("5");
    expect(warm.status).toBe(200);
    expect(warm.body).toContain("warm");
  });

  test("stops the job at the candidate cap and keeps the worker warm", async () => {
    const capped = await request("3");
    expect(capped.status).toBe(200);
    expect(capped.body).toContain("https://c.test/7/master.m3u8");
    expect(capped.body).not.toContain("https://c.test/8/master.m3u8");
    const warm = await request("5");
    expect(warm.status).toBe(200);
    expect(warm.body).toContain("warm");
  });

  test("answers a clean empty 200 when a healthy worker finds no sources", async () => {
    const response = await request("6");
    expect(response.status).toBe(200);
    expect(response.body).toBe("");
  });

  test("answers 502 when the worker reports a failed extraction", async () => {
    const response = await request("9");
    expect(response.status).toBe(502);
    expect(response.body).toBe("");
  });

  test("stops the job at the 49th relay call and keeps the worker warm", async () => {
    const capped = await request("7");
    expect(capped.status).toBe(502);
    const within = await request("8");
    expect(within.status).toBe(200);
    const warm = await request("5");
    expect(warm.status).toBe(200);
    expect(warm.body).toContain("warm");
  });

  test("kills a worker that ignores stop and answers 502 on its deadline", async () => {
    const started = Date.now();
    const response = await request("4");
    expect(response.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(4000);
    const cold = await request("5");
    expect(cold.status).toBe(200);
    expect(cold.body).not.toContain("warm");
  });
});
