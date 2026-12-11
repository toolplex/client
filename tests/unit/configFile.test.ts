/**
 * Unit tests for server-manager/configFile — writes to server_config.json from
 * several server-manager processes at once (one per client session; the cloud
 * agent starts several together when runs are scheduled on the same minute).
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { promises as fs } from "fs";
import { spawn } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import os from "os";
import path from "path";
import { withFileLock, writeFileAtomic } from "../../src/server-manager/configFile.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.join(here, "../../src/server-manager/configFile.js")).href;

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "tp-config-file-"));
}

/** Leftovers in the folder besides the config itself: temp files, locks. */
async function leftovers(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((n) => n !== "server_config.json");
}

function runWorker(script: string, args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, "--", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

/** A worker process doing what saveConfig does: read, merge one entry, write, N times. */
const MERGE_WORKER = `
import { promises as fs } from "fs";
import { withFileLock, writeFileAtomic } from ${JSON.stringify(moduleUrl)};
const [target, worker, rounds] = process.argv.slice(-3);
for (let i = 0; i < Number(rounds); i++) {
  await withFileLock(target, async () => {
    let existing = {};
    try { existing = JSON.parse(await fs.readFile(target, "utf-8")); } catch {}
    existing[worker + "-" + i] = { worker, i };
    await writeFileAtomic(target, JSON.stringify(existing, null, 2));
  });
}
`;

describe("configFile", () => {
  it("keeps every entry when eight processes save at the same moment", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    const workers = 8;
    const rounds = 25;
    const results = await Promise.all(
      Array.from({ length: workers }, (_, w) => runWorker(MERGE_WORKER, [target, `w${w}`, String(rounds)])),
    );
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    const saved = JSON.parse(await fs.readFile(target, "utf-8"));
    assert.equal(Object.keys(saved).length, workers * rounds);
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never loses a write's own temp file to another writer (no ENOENT)", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => writeFileAtomic(target, JSON.stringify({ i }))),
    );
    assert.ok("i" in JSON.parse(await fs.readFile(target, "utf-8")));
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("orders lock holders in one process too", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    const order: string[] = [];
    const slow = withFileLock(target, async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 150));
      order.push("a-end");
    });
    await new Promise((r) => setTimeout(r, 20));
    const fast = withFileLock(target, async () => {
      order.push("b");
    });
    await Promise.all([slow, fast]);
    assert.deepEqual(order, ["a-start", "a-end", "b"]);
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("takes over a lock whose holder has exited", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    // A process that has run and gone: its pid no longer exists.
    const gone = spawn(process.execPath, ["-e", ""]);
    const pid = gone.pid!;
    await new Promise((r) => gone.on("close", r));
    await fs.writeFile(`${target}.lock`, `${pid}:left-behind`);
    const started = Date.now();
    await withFileLock(target, async () => undefined, { waitMs: 2_000 });
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("takes over a lock held far longer than any write takes", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    // Held by a live process (this one) but untouched for a minute.
    await fs.writeFile(`${target}.lock`, `${process.pid}:hung`);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${target}.lock`, old, old);
    await withFileLock(target, async () => undefined, { waitMs: 2_000 });
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("waits for a live holder and gives up with an error after the wait", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    await fs.writeFile(`${target}.lock`, `${process.pid}:busy`);
    await assert.rejects(
      withFileLock(target, async () => undefined, { waitMs: 200 }),
      /Timed out after 200 ms/,
    );
    // The live holder's lock is still there.
    assert.equal(await fs.readFile(`${target}.lock`, "utf-8"), `${process.pid}:busy`);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("does not remove a lock that is no longer its own", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    await withFileLock(target, async () => {
      // Someone took over (as if this holder had hung): their lock must stay.
      await fs.writeFile(`${target}.lock`, "999999:someone-else");
    });
    assert.equal(await fs.readFile(`${target}.lock`, "utf-8"), "999999:someone-else");
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("releases the lock when the work throws", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    await assert.rejects(
      withFileLock(target, async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
