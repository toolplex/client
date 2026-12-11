/**
 * Safe writes to a file that several processes share.
 *
 * server_config.json is read and rewritten by every server-manager process on
 * the machine, and each ToolPlex client session starts its own (the cloud
 * agent starts one per chat or report run, so runs scheduled on the hour start
 * several at once). An in-memory lock only orders the writes of one process,
 * so two things are needed across processes:
 *
 * - each write goes to its own temporary file before the rename: with one
 *   shared ".tmp" name, a second writer's rename found the first writer had
 *   already moved it (ENOENT) and its run failed;
 * - the read-merge-write happens under a lock file, or two saves at the same
 *   moment each write their own merge and one silently drops the other's entry.
 */
import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";

/** A lock older than this is from a holder that died or hung (a write takes milliseconds). */
export const LOCK_STALE_MS = 15_000;
/** How long to wait for the lock before giving up with an error. */
export const LOCK_WAIT_MS = 30_000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A takeover guard older than this was left by a process that died taking over. */
const GUARD_STALE_MS = 5_000;

interface LockState {
  ino: number;
  mtimeMs: number;
  owner: string;
}

/** The lock as one open file shows it (its identity, age and owner from the same file), or null. */
async function readLock(lockPath: string): Promise<LockState | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(lockPath, "r");
  } catch {
    return null; // released
  }
  try {
    const stat = await handle.stat();
    const owner = await handle.readFile("utf-8");
    return { ino: stat.ino, mtimeMs: stat.mtimeMs, owner };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Whether a lock was left by a holder that is gone (its process no longer
 * runs) or has held it far longer than any write takes. An empty file is a
 * holder between creating and writing it: stale only by age.
 */
function isStale(lock: LockState, staleMs: number): boolean {
  if (Date.now() - lock.mtimeMs > staleMs) return true;
  if (lock.owner.length === 0) return false;
  return !isAlive(Number(lock.owner.split(":")[0]));
}

const sameLock = (a: LockState | null, b: LockState): boolean =>
  a !== null &&
  a.ino === b.ino &&
  a.mtimeMs === b.mtimeMs &&
  a.owner === b.owner;

/**
 * Removes the stale lock `judged`, and never a live one. Takeovers happen one
 * at a time (under `<lock>.takeover`, created exclusively), and the lock is
 * judged again under that guard: if another process has already taken over
 * and a fresh lock stands in its place, it is left alone. True only when the
 * stale lock was actually removed.
 */
async function removeStale(
  lockPath: string,
  judged: LockState,
  staleMs: number,
): Promise<boolean> {
  const guard = `${lockPath}.takeover`;
  try {
    await (await fs.open(guard, "wx")).close();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const stat = await fs.stat(guard).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > GUARD_STALE_MS)
        await fs.unlink(guard).catch(() => undefined);
    }
    return false;
  }
  try {
    const again = await readLock(lockPath);
    if (!sameLock(again, judged) || !isStale(again!, staleMs)) return false;
    await fs.unlink(lockPath);
    return true;
  } catch {
    return false; // could not be removed (e.g. in use on Windows): wait and try again
  } finally {
    await fs.unlink(guard).catch(() => undefined);
  }
}

/** Errors from creating the lock that mean "someone else has it", not a real failure. */
function isBusy(err: NodeJS.ErrnoException): boolean {
  if (err.code === "EEXIST") return true;
  // Windows: a lock being deleted while another process reads it is "delete pending" for a moment.
  return (
    process.platform === "win32" &&
    ["EPERM", "EACCES", "EBUSY"].includes(err.code ?? "")
  );
}

/**
 * Runs `fn` while holding `<target>.lock`, created exclusively so that only
 * one process at a time holds it. Waits (with jitter) while another holds it,
 * takes over a stale lock, and gives up after `waitMs`.
 *
 * Not re-entrant: `fn` must not take the same lock again.
 */
export async function withFileLock<T>(
  target: string,
  fn: () => Promise<T>,
  opts: { staleMs?: number; waitMs?: number } = {},
): Promise<T> {
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS;
  const lockPath = `${target}.lock`;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + waitMs;
  await fs.mkdir(path.dirname(target), { recursive: true });

  for (;;) {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(lockPath, "wx");
    } catch (err) {
      if (!isBusy(err as NodeJS.ErrnoException)) throw err;
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        const lock = await readLock(lockPath);
        if (
          lock &&
          isStale(lock, staleMs) &&
          (await removeStale(lockPath, lock, staleMs))
        )
          continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${waitMs} ms waiting for ${lockPath}`);
      }
      await sleep(15 + Math.random() * 45);
      continue;
    }
    try {
      await handle.writeFile(token);
      await handle.close();
    } catch (err) {
      // Never leave an ownerless lock behind for others to wait out.
      await handle.close().catch(() => undefined);
      await fs.unlink(lockPath).catch(() => undefined);
      throw err;
    }
    break;
  }

  try {
    return await fn();
  } finally {
    // Release only our own lock (a holder that took far too long may have had it taken over).
    const lock = await readLock(lockPath);
    if (lock?.owner === token) await fs.unlink(lockPath).catch(() => undefined);
  }
}

/**
 * Writes `contents` to `target` through a temporary file of this write's own,
 * then renames it into place, so readers only ever see a whole file.
 */
export async function writeFileAtomic(
  target: string,
  contents: string,
): Promise<void> {
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, contents);
    await fs.rename(tempPath, target);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}
