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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

/**
 * The owner token of the lock at `lockPath` when it was left by a holder that
 * is gone (its process no longer runs) or has held it far longer than any
 * write takes; null when it is live (or already released).
 */
async function staleOwner(lockPath: string, staleMs: number): Promise<string | null> {
  try {
    const [stat, owner] = await Promise.all([fs.stat(lockPath), fs.readFile(lockPath, "utf-8")]);
    if (Date.now() - stat.mtimeMs > staleMs) return owner;
    // An empty file is a holder between creating and writing it: not stale on that alone.
    if (owner.length === 0) return null;
    return isAlive(Number(owner.split(":")[0])) ? null : owner;
  } catch {
    // Gone already (released): try again at once.
    return null;
  }
}

/**
 * Removes a stale lock without ever removing a live one: it is moved aside
 * under a name of our own and deleted only if what was moved is the stale lock
 * we judged; if another process had meanwhile replaced it with a fresh lock,
 * that one goes back (a hard link, which never overwrites a newer lock).
 */
async function removeStale(lockPath: string, owner: string): Promise<void> {
  const aside = `${lockPath}.stale.${randomUUID()}`;
  try {
    await fs.rename(lockPath, aside);
  } catch {
    return; // someone else moved or released it first
  }
  const moved = await fs.readFile(aside, "utf-8").catch(() => null);
  if (moved !== owner) await fs.link(aside, lockPath).catch(() => undefined);
  await fs.unlink(aside).catch(() => undefined);
}

/**
 * Runs `fn` while holding `<target>.lock`, created exclusively so that only
 * one process at a time holds it. Waits (with jitter) while another holds it,
 * takes over a stale lock, and gives up after `waitMs`.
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
    try {
      const handle = await fs.open(lockPath, "wx");
      try {
        await handle.writeFile(token);
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const stale = await staleOwner(lockPath, staleMs);
      if (stale !== null) {
        await removeStale(lockPath, stale);
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${waitMs} ms waiting for ${lockPath}`);
      }
      await sleep(15 + Math.random() * 45);
    }
  }

  try {
    return await fn();
  } finally {
    // Release only our own lock (a holder that took far too long may have had it taken over).
    try {
      if ((await fs.readFile(lockPath, "utf-8")) === token) await fs.unlink(lockPath);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Writes `contents` to `target` through a temporary file of this write's own,
 * then renames it into place, so readers only ever see a whole file.
 */
export async function writeFileAtomic(target: string, contents: string): Promise<void> {
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, contents);
    await fs.rename(tempPath, target);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}
