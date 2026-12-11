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
import {
  withFileLock,
  writeFileAtomic,
} from "../../src/server-manager/configFile.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(
  path.join(here, "../../src/server-manager/configFile.js"),
).href;

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "tp-config-file-"));
}

/** Leftovers in the folder besides the config itself: temp files, locks. */
async function leftovers(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((n) => n !== "server_config.json");
}

function runWorker(
  script: string,
  args: string[],
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ...args],
      {
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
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

/**
 * A worker process that takes the lock N times and, inside it, claims a
 * marker file exclusively: finding the marker already there means two
 * holders at once. Prints the number of such overlaps.
 */
const EXCLUSION_WORKER = `
import { promises as fs } from "fs";
import { withFileLock } from ${JSON.stringify(moduleUrl)};
const [target, name, rounds, staleMs] = process.argv.slice(-4);
const marker = target + ".inside";
let overlaps = 0;
for (let i = 0; i < Number(rounds); i++) {
  await withFileLock(target, async () => {
    try {
      await (await fs.open(marker, "wx")).close();
    } catch (e) {
      if (e.code === "EEXIST") { overlaps++; return; }
      throw e;
    }
    await fs.unlink(marker);
  }, { staleMs: Number(staleMs), waitMs: 20000 });
}
console.log(overlaps);
`;

/** Keeps leaving locks behind as a crashed holder would (dead pid, or a live one gone quiet for minutes). */
const PLANTER = `
import { promises as fs } from "fs";
const [target, plants, mode, deadPid] = process.argv.slice(-4);
const lock = target + ".lock";
let planted = 0;
const until = Date.now() + 3000;
while (planted < Number(plants) && Date.now() < until) {
  try {
    const h = await fs.open(lock, "wx");
    await h.writeFile(mode === "dead" ? deadPid + ":crashed" : process.pid + ":quiet");
    await h.close();
    if (mode === "old") { const old = new Date(Date.now() - 600000); await fs.utimes(lock, old, old).catch(() => {}); }
    planted++;
  } catch (e) { if (e.code !== "EEXIST") throw e; }
  await new Promise((r) => setTimeout(r, Math.random() * 4));
}
`;

function runWorkerOut(
  script: string,
  args: string[],
): Promise<{ code: number | null; out: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ...args],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let stderr = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, out, stderr }));
  });
}

async function deadPid(): Promise<number> {
  const gone = spawn(process.execPath, ["-e", ""]);
  const pid = gone.pid!;
  await new Promise((r) => gone.on("close", r));
  return pid;
}

describe("configFile", () => {
  it("keeps every entry when eight processes save at the same moment", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    const workers = 8;
    const rounds = 25;
    const results = await Promise.all(
      Array.from({ length: workers }, (_, w) =>
        runWorker(MERGE_WORKER, [target, `w${w}`, String(rounds)]),
      ),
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
      Array.from({ length: 50 }, (_, i) =>
        writeFileAtomic(target, JSON.stringify({ i })),
      ),
    );
    assert.ok("i" in JSON.parse(await fs.readFile(target, "utf-8")));
    assert.deepEqual(await leftovers(dir), []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("orders lock holders in one process too", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    const order: string[] = [];
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const slow = withFileLock(target, async () => {
      order.push("a-start");
      entered();
      await new Promise((r) => setTimeout(r, 150));
      order.push("a-end");
    });
    await inside;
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
    assert.equal(
      await fs.readFile(`${target}.lock`, "utf-8"),
      `${process.pid}:busy`,
    );
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("does not remove a lock that is no longer its own", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    await withFileLock(target, async () => {
      // Someone took over (as if this holder had hung): their lock must stay.
      await fs.writeFile(`${target}.lock`, "999999:someone-else");
    });
    assert.equal(
      await fs.readFile(`${target}.lock`, "utf-8"),
      "999999:someone-else",
    );
    await fs.rm(dir, { recursive: true, force: true });
  });

  for (const mode of ["dead", "old"] as const) {
    it(`never has two holders while stale locks (${mode}) are being taken over`, async () => {
      const dir = await tempDir();
      const target = path.join(dir, "server_config.json");
      const pid = await deadPid();
      const workers = Array.from({ length: 8 }, (_, w) =>
        runWorkerOut(EXCLUSION_WORKER, [target, `w${w}`, "120", "15000"]),
      );
      const planter = runWorkerOut(PLANTER, [target, "200", mode, String(pid)]);
      const results = await Promise.all([...workers, planter]);
      for (const r of results) assert.equal(r.code, 0, r.stderr);
      const overlaps = results
        .slice(0, 8)
        .reduce((n, r) => n + Number(r.out.trim()), 0);
      assert.equal(overlaps, 0);
      await fs.rm(dir, { recursive: true, force: true });
    });
  }

  it("keeps to its wait when a stale lock cannot be removed (no busy loop)", async (t) => {
    if (process.platform === "win32" || process.getuid?.() === 0)
      return t.skip("needs a non-root POSIX user");
    const dir = await tempDir();
    const target = path.join(dir, "server_config.json");
    await fs.writeFile(`${target}.lock`, `${await deadPid()}:crashed`);
    await fs.chmod(dir, 0o555); // the stale lock can't be deleted, nor a guard made
    try {
      const started = Date.now();
      await assert.rejects(
        withFileLock(target, async () => undefined, { waitMs: 300 }),
        /Timed out/,
      );
      assert.ok(Date.now() - started < 2_000);
    } finally {
      await fs.chmod(dir, 0o755);
      await fs.rm(dir, { recursive: true, force: true });
    }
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
