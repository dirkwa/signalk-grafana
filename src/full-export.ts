import type { Response } from "express";
import { createReadStream } from "fs";
import { lstat, mkdir, readdir, stat, unlink } from "fs/promises";
import { createHash } from "crypto";
import { join, normalize, relative, sep } from "path";
import { addAbortSignal, type Readable } from "stream";
import { pipeline } from "stream/promises";
import { DatabaseSync, backup } from "node:sqlite";

// Narrow request shape — handlers read only `req.params`. Typing it
// this way lets tests pass plain `{ params: {...} }` objects without
// `as never` casts.
export interface ExportRequest {
  params: Record<string, string | string[] | undefined>;
}

// The full export signalk-backup reads: a consistent SQLite checkpoint
// of grafana.db plus the dashboard JSONs and provisioning YAMLs. It is
// served over HTTP (the handle* functions) and offered in process under
// the PropertyValue BACKUP_EXPORT_PROPERTY, whose contract is
// signalk-backup's docs/export-offers.md; the in-process path needs no
// login, so exports work when server security is on. Both paths share
// the open* functions. Mirrors the signalk-questdb export pattern so
// signalk-backup can treat both plugins uniformly.

export const BACKUP_EXPORT_PROPERTY = "signalk-backup:exporters";
const PLUGIN_ID = "signalk-grafana";

// An export that failed, with the status the HTTP route answers.
export class ExportError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// `/var/lib/grafana` is bind-mounted to `<dataDir>/grafana-data` (see
// src/index.ts where the container config is built). Both the live DB
// and the checkpoint live under that subtree so the plugin can reach
// them with plain fs APIs.
const GRAFANA_DATA_SUBDIR = "grafana-data";
const CHECKPOINT_SUBDIR = ".signalk-backup";
const CHECKPOINT_FILE = "grafana-backup.db";
const GRAFANA_DB_FILENAME = "grafana.db";
const CHECKPOINT_HOST_SUBPATH = join(
  GRAFANA_DATA_SUBDIR,
  CHECKPOINT_SUBDIR,
  CHECKPOINT_FILE,
);

// Dashboard files live under <dataDir>/dashboards/ and are flat JSON
// files (one dashboard per file). Provisioning lives under
// <dataDir>/provisioning/ with `datasources/` and `dashboards/`
// subdirectories of YAML.
const DASHBOARDS_SUBDIR = "dashboards";
const PROVISIONING_SUBDIR = "provisioning";

// File names are validated against this pattern before being used in
// a filesystem read. Allow letters / digits / dot / dash / underscore;
// disallow anything that could escape the directory or hide intent.
const SAFE_FILENAME = /^[a-zA-Z0-9._-]+$/;

// Online-backup hook. Defaults to node:sqlite's `backup()` against the
// bind-mounted grafana.db; tests inject a gated stub to exercise the
// coalesce/race logic without touching disk.
export type DbBackupFn = (
  sourcePath: string,
  destPath: string,
) => Promise<void>;

export interface FullExportDeps {
  dataDir: string;
  dbBackup?: DbBackupFn;
  log?: (msg: string) => void;
}

// Coalesce concurrent DB-export requests onto a single sqlite3 .backup
// and synchronize cleanup so the file lives long enough for every
// piggybacking reader to consume it. Without coalescing, a periodic
// scheduler firing at the same moment as a manual export would race
// on the same checkpoint file. Without reader counting, the first
// finisher would unlink the file out from under the second reader
// (the second reader's createReadStream would hit ENOENT).
let inflightDbExport: Promise<void> | null = null;
let inflightReaders = 0;

function defaultLog(msg: string): void {
  console.error(`[full-export] ${msg}`);
}

function sendExportError(res: Response, err: unknown): void {
  if (err instanceof ExportError) {
    sendError(res, err.status, err.message);
  } else {
    sendError(res, 500, err instanceof Error ? err.message : "stream failed");
  }
}

function sendError(res: Response, status: number, message: string): void {
  if (res.headersSent) {
    // Stream already started — best we can do is destroy the response.
    res.destroy();
    return;
  }
  res.status(status).json({ error: message });
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

// Resolve a host path inside a known root, refusing anything that
// escapes via `..` or absolute paths. Returns the resolved path on
// success, throws otherwise.
function safeJoin(root: string, ...parts: string[]): string {
  const candidate = normalize(join(root, ...parts));
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || rel.startsWith(sep) || rel === "") {
    throw new Error(`path escapes root: ${parts.join("/")}`);
  }
  return candidate;
}

async function defaultDbBackup(
  sourcePath: string,
  destPath: string,
): Promise<void> {
  const src = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(src, destPath);
  } finally {
    src.close();
  }
}

async function runCheckpoint(deps: FullExportDeps): Promise<string> {
  const log = deps.log ?? defaultLog;
  const sourcePath = join(
    deps.dataDir,
    GRAFANA_DATA_SUBDIR,
    GRAFANA_DB_FILENAME,
  );
  const hostPath = join(deps.dataDir, CHECKPOINT_HOST_SUBPATH);
  const dbBackup = deps.dbBackup ?? defaultDbBackup;

  await mkdir(join(deps.dataDir, GRAFANA_DATA_SUBDIR, CHECKPOINT_SUBDIR), {
    recursive: true,
  });
  // Drop any previous checkpoint first — node:sqlite backup() overwrites
  // an existing file, but leaving stale bytes around on failure would
  // mask the error.
  await unlink(hostPath).catch(() => {});

  await dbBackup(sourcePath, hostPath);

  // Sanity-check the checkpoint is a real SQLite file before we stream
  // it. A 0-byte file shouldn't be possible with node:sqlite backup()
  // succeeding, but cheap to verify and gives a clearer error than the
  // client seeing a truncated body.
  const st = await stat(hostPath);
  if (st.size === 0) {
    throw new Error(`checkpoint produced an empty file at ${hostPath}`);
  }
  log(`wrote SQLite checkpoint: ${st.size} bytes`);
  return hostPath;
}

// Coalesce: piggyback on any in-flight checkpoint AND keep the
// checkpoint file alive until the last coalesced reader finishes
// streaming it. Increment before the await so a request arriving
// during another request's streaming phase still pins the file.
export async function openDbCheckpoint(
  deps: FullExportDeps,
): Promise<Readable> {
  inflightReaders++;
  if (!inflightDbExport) {
    inflightDbExport = runCheckpoint(deps).then(() => undefined);
  }
  try {
    await inflightDbExport;
  } catch (err) {
    releaseReader();
    throw new ExportError(
      500,
      err instanceof Error ? err.message : "checkpoint failed",
    );
  }
  const stream = createReadStream(join(deps.dataDir, CHECKPOINT_HOST_SUBPATH));
  stream.once("close", releaseReader);
  return stream;
}

export async function handleDbExport(
  _req: ExportRequest,
  res: Response,
  deps: FullExportDeps,
): Promise<void> {
  let source: Readable;
  try {
    source = await openDbCheckpoint(deps);
  } catch (err) {
    sendExportError(res, err);
    return;
  }

  res.setHeader("content-type", "application/octet-stream");
  try {
    await pipeline(source, res);
  } catch (err) {
    (deps.log ?? defaultLog)(
      `stream failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Response is already in-flight; can't change status. The client
    // sees a truncated body and treats it as a failed download.
  }
}

// Drop the in-flight reader count by one; when the last reader leaves,
// clear the inflight slot so the next request triggers a fresh
// checkpoint.
//
// We deliberately do NOT unlink the checkpoint file here. The previous
// version did, and CR caught the race: clearing `inflightDbExport`
// before `await unlink` lets a new request start a fresh checkpoint
// at the same hostPath, and the still-pending unlink from the old
// generation can then delete the new file out from under it.
// Reversing the order doesn't help either (it just shifts the race).
// Generation-unique filenames would also work but add plumbing.
//
// Instead we rely on `runCheckpoint` clearing the file at the start
// of every export via `unlink`. The leftover sits under
// `<dataDir>/grafana-data/.signalk-backup/grafana-backup.db` — a
// hidden subdir of an already-private bind mount, ~MB scale, owned
// by the SignalK user — until the next scheduled export overwrites
// it. Worst-case crash-before-next-export leaves one stale file there.
function releaseReader(): void {
  inflightReaders--;
  if (inflightReaders > 0) return;
  inflightDbExport = null;
}

interface ManifestEntry {
  name: string;
  relPath?: string;
  sha256: string;
  bytes: number;
}

async function buildManifest(
  root: string,
  keepRelPath: boolean,
): Promise<ManifestEntry[]> {
  const out: ManifestEntry[] = [];

  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // Missing root just means the user hasn't generated anything
      // there yet (e.g. fresh install). Empty manifest is the right
      // response, not a 500.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Skip subdirectories entirely in flat mode (dashboards). Without
        // this, a nested file would be advertised in the manifest by its
        // basename only — but `/dashboards/:name` only accepts a single
        // segment, so the client couldn't fetch it. Recursive walks stay
        // enabled for provisioning where the per-file endpoint accepts
        // an encoded relPath.
        if (keepRelPath) await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const st = await stat(full);
      const hash = await sha256File(full);
      const rel = relative(root, full);
      out.push({
        name: entry.name,
        // `relPath` is only meaningful for the provisioning tree
        // which has subdirectories. Dashboards is flat, so we omit it
        // to keep the manifest shape obvious.
        ...(keepRelPath ? { relPath: rel } : {}),
        sha256: hash,
        bytes: st.size,
      });
    }
  }

  await walk(root);
  // Sort for deterministic output — kopia dedup loves byte-stable.
  out.sort((a, b) => (a.relPath ?? a.name).localeCompare(b.relPath ?? b.name));
  return out;
}

export async function dashboardManifest(
  deps: FullExportDeps,
): Promise<ManifestEntry[]> {
  return buildManifest(join(deps.dataDir, DASHBOARDS_SUBDIR), false);
}

export async function provisioningManifest(
  deps: FullExportDeps,
): Promise<ManifestEntry[]> {
  return buildManifest(join(deps.dataDir, PROVISIONING_SUBDIR), true);
}

async function manifestResponse(
  res: Response,
  build: () => Promise<unknown>,
): Promise<void> {
  try {
    res.json(await build());
  } catch (err) {
    sendError(
      res,
      500,
      err instanceof Error ? err.message : "manifest build failed",
    );
  }
}

export async function handleDashboardManifest(
  _req: ExportRequest,
  res: Response,
  deps: FullExportDeps,
): Promise<void> {
  await manifestResponse(res, async () => ({
    dashboards: await dashboardManifest(deps),
  }));
}

export async function handleProvisioningManifest(
  _req: ExportRequest,
  res: Response,
  deps: FullExportDeps,
): Promise<void> {
  await manifestResponse(res, async () => ({
    files: await provisioningManifest(deps),
  }));
}

// lstat (not stat) so we see the symlink itself rather than its target.
// Refusing symlinks closes the "plant a symlink inside /dashboards
// pointing to /etc/passwd" hole — safeJoin only does lexical containment
// so it can't detect that on its own.
async function openRegularFile(
  filePath: string,
  missing: string,
): Promise<Readable> {
  let st;
  try {
    st = await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ExportError(404, missing);
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new ExportError(400, "symlink rejected");
  }
  if (!st.isFile()) {
    throw new ExportError(404, "not a file");
  }
  return createReadStream(filePath);
}

export async function openDashboardFile(
  deps: FullExportDeps,
  name: string,
): Promise<Readable> {
  // SAFE_FILENAME allows `.` and `..` as a side-effect of `[a-zA-Z0-9._-]+`,
  // so reject them explicitly. Without this they'd hit safeJoin and produce
  // a 500 with a "path escapes root" message that leaks an internal detail
  // (and is the wrong status — the input is malformed, not the runtime).
  if (name === "." || name === ".." || !SAFE_FILENAME.test(name)) {
    throw new ExportError(400, "invalid dashboard name");
  }
  const root = join(deps.dataDir, DASHBOARDS_SUBDIR);
  return openRegularFile(safeJoin(root, name), "dashboard not found");
}

// Reject any segment containing `..` even before joining, then run
// safeJoin to refuse anything that escapes the provisioning root.
export async function openProvisioningFile(
  deps: FullExportDeps,
  relPath: string,
): Promise<Readable> {
  const segments = relPath.split("/").filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((s) => s === ".." || s === "." || !SAFE_FILENAME.test(s))
  ) {
    throw new ExportError(400, "invalid provisioning path");
  }
  const root = join(deps.dataDir, PROVISIONING_SUBDIR);
  return openRegularFile(safeJoin(root, ...segments), "file not found");
}

async function fileResponse(
  res: Response,
  contentType: string,
  open: () => Promise<Readable>,
): Promise<void> {
  try {
    const source = await open();
    res.setHeader("content-type", contentType);
    await pipeline(source, res);
  } catch (err) {
    sendExportError(res, err);
  }
}

export async function handleDashboardFile(
  req: ExportRequest,
  res: Response,
  deps: FullExportDeps,
): Promise<void> {
  const rawName = req.params.name;
  const name = typeof rawName === "string" ? rawName : "";
  await fileResponse(res, "application/json", () =>
    openDashboardFile(deps, name),
  );
}

export async function handleProvisioningFile(
  req: ExportRequest,
  res: Response,
  deps: FullExportDeps,
): Promise<void> {
  // Express collapses path params on a single `:relPath` segment; the
  // signalk-backup side url-encodes the slashes, so decode here.
  const rawRelPath = req.params.relPath;
  const encoded = typeof rawRelPath === "string" ? rawRelPath : "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    sendError(res, 400, "invalid path encoding");
    return;
  }
  // YAML — content-type is more about "give me bytes" than format
  // detection on the consumer side, so use text/yaml for clarity.
  await fileResponse(res, "text/yaml", () =>
    openProvisioningFile(deps, decoded),
  );
}

export interface BackupExportOffer {
  apiVersion: 1;
  pluginId: string;
  getJson(path: readonly string[]): Promise<unknown>;
  getStream(
    path: readonly string[],
    opts: { signal: AbortSignal },
  ): Promise<Readable>;
}

// getDeps answers null while the plugin is stopped.
export function backupExportOffer(
  getDeps: () => FullExportDeps | null,
): BackupExportOffer {
  const running = (): FullExportDeps => {
    const deps = getDeps();
    if (!deps) throw new Error(`${PLUGIN_ID} is not running`);
    return deps;
  };
  const unknownPath = (path: readonly string[]) =>
    new Error(`unknown export path: ${path.join("/")}`);

  return {
    apiVersion: 1,
    pluginId: PLUGIN_ID,
    getJson: async (path) => {
      const deps = running();
      if (path.length === 1 && path[0] === "dashboards") {
        return { dashboards: await dashboardManifest(deps) };
      }
      if (path.length === 1 && path[0] === "provisioning") {
        return { files: await provisioningManifest(deps) };
      }
      throw unknownPath(path);
    },
    getStream: async (path, { signal }) => {
      signal.throwIfAborted();
      const deps = running();
      let source: Readable;
      if (path.length === 1 && path[0] === "db") {
        source = await openDbCheckpoint(deps);
      } else if (path.length === 2 && path[0] === "dashboards") {
        source = await openDashboardFile(deps, path[1]);
      } else if (path.length === 2 && path[0] === "provisioning") {
        source = await openProvisioningFile(deps, path[1]);
      } else {
        throw unknownPath(path);
      }
      return addAbortSignal(signal, source);
    },
  };
}

// Test-only escape hatch so the in-process lock can be reset between
// test cases. Exported with a leading underscore to flag intent.
export function _resetInflightForTesting(): void {
  inflightDbExport = null;
  inflightReaders = 0;
}
