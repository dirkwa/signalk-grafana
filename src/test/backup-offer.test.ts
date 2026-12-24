import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { Readable } from "stream";
import {
  BACKUP_EXPORT_PROPERTY,
  ExportError,
  _resetInflightForTesting,
  backupExportOffer,
  type DbBackupFn,
  type FullExportDeps,
} from "../full-export.js";
import plugin from "../index.js";

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

function seededDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "grafana-offer-"));
  mkdirSync(join(dataDir, "dashboards"), { recursive: true });
  writeFileSync(join(dataDir, "dashboards", "boat.json"), "{}");
  mkdirSync(join(dataDir, "provisioning", "datasources"), { recursive: true });
  writeFileSync(
    join(dataDir, "provisioning", "datasources", "questdb.yaml"),
    "apiVersion: 1",
  );
  return dataDir;
}

const signal = () => AbortSignal.timeout(5000);

describe("backup export offer", () => {
  let dataDir = "";
  afterEach(() => {
    _resetInflightForTesting();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("lists dashboards and provisioning like the HTTP manifests", async () => {
    dataDir = seededDataDir();
    const offer = backupExportOffer(() => ({ dataDir }));
    const dashboards = (await offer.getJson(["dashboards"])) as {
      dashboards: { name: string }[];
    };
    const provisioning = (await offer.getJson(["provisioning"])) as {
      files: { relPath: string }[];
    };
    assert.deepEqual(
      dashboards.dashboards.map((d) => d.name),
      ["boat.json"],
    );
    assert.deepEqual(
      provisioning.files.map((f) => f.relPath),
      ["datasources/questdb.yaml"],
    );
  });

  it("streams files by their unencoded path", async () => {
    dataDir = seededDataDir();
    const offer = backupExportOffer(() => ({ dataDir }));
    const yaml = await offer.getStream(
      ["provisioning", "datasources/questdb.yaml"],
      { signal: signal() },
    );
    assert.equal(await readAll(yaml), "apiVersion: 1");
    const dashboard = await offer.getStream(["dashboards", "boat.json"], {
      signal: signal(),
    });
    assert.equal(await readAll(dashboard), "{}");
  });

  it("takes a fresh checkpoint once the last reader is done", async () => {
    dataDir = seededDataDir();
    let backups = 0;
    const dbBackup: DbBackupFn = async (_src, dest) => {
      backups++;
      writeFileSync(dest, `checkpoint ${backups}`);
    };
    const deps: FullExportDeps = { dataDir, dbBackup };
    const offer = backupExportOffer(() => deps);

    const first = await offer.getStream(["db"], { signal: signal() });
    assert.equal(await readAll(first), "checkpoint 1");
    await new Promise((resolve) => setImmediate(resolve));
    const second = await offer.getStream(["db"], { signal: signal() });
    assert.equal(await readAll(second), "checkpoint 2");
  });

  it("ends the stream when the export is aborted", async () => {
    dataDir = seededDataDir();
    const offer = backupExportOffer(() => ({ dataDir }));
    const controller = new AbortController();
    const stream = await offer.getStream(["dashboards", "boat.json"], {
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(readAll(stream), { name: "AbortError" });
  });

  it("rejects paths outside the export", async () => {
    dataDir = seededDataDir();
    const offer = backupExportOffer(() => ({ dataDir }));
    await assert.rejects(
      offer.getStream(["provisioning", "../dashboards/boat.json"], {
        signal: signal(),
      }),
      (err: unknown) => err instanceof ExportError && err.status === 400,
    );
    await assert.rejects(
      offer.getStream(["dashboards", ".."], { signal: signal() }),
      (err: unknown) => err instanceof ExportError && err.status === 400,
    );
    await assert.rejects(
      offer.getStream(["dashboards", "missing.json"], { signal: signal() }),
      (err: unknown) => err instanceof ExportError && err.status === 404,
    );
    await assert.rejects(offer.getJson(["db"]), /unknown export path/);
  });

  it("rejects while the plugin is stopped", async () => {
    const offer = backupExportOffer(() => null);
    await assert.rejects(offer.getJson(["dashboards"]), /not running/);
  });
});

describe("plugin backup export offer", () => {
  const globals = globalThis as { __signalk_containerManager?: unknown };
  afterEach(() => {
    delete globals.__signalk_containerManager;
  });

  it("is emitted once per process and follows start and stop", async (t) => {
    // A manager without a runtime ends asyncStart at once; the helper's
    // wait timer is faked so it does not hold the test process open.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    globals.__signalk_containerManager = {
      getRuntime: () => null,
      whenReady: async () => undefined,
    };
    const dataDir = seededDataDir();
    const emitted: { name: string; value: unknown }[] = [];
    const noop = () => undefined;
    const instance = plugin({
      debug: noop,
      error: noop,
      setPluginStatus: noop,
      setPluginError: noop,
      getDataDirPath: () => dataDir,
      emitPropertyValue: (name, value) => emitted.push({ name, value }),
    });

    instance.start({} as Parameters<typeof instance.start>[0]);
    await instance.stop();
    instance.start({} as Parameters<typeof instance.start>[0]);

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].name, BACKUP_EXPORT_PROPERTY);
    const offer = emitted[0].value as ReturnType<typeof backupExportOffer>;
    assert.equal(offer.pluginId, "signalk-grafana");
    await offer.getJson(["dashboards"]);

    await instance.stop();
    await assert.rejects(offer.getJson(["dashboards"]), /not running/);
    rmSync(dataDir, { recursive: true, force: true });
  });
});
