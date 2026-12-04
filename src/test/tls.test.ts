import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, Server } from "node:https";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CERT_FILE,
  certificateChain,
  fetchUnverified,
  KEY_FILE,
  stageSignalkCertificate,
  stagedCertificateDigest,
  TLS_DIR,
} from "../tls.js";

const LEAF = "-----BEGIN CERTIFICATE-----\nTEVBRg==\n-----END CERTIFICATE-----";
const CA = "-----BEGIN CERTIFICATE-----\nQ0E=\n-----END CERTIFICATE-----";
const KEY = "-----BEGIN PRIVATE KEY-----\nS0VZ\n-----END PRIVATE KEY-----\n";

// A throwaway self-signed certificate for boat.local, valid until 2126; it secures nothing.
const SELF_SIGNED_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBlzCCAT6gAwIBAgIUIXY5FFG8gtOrBh0t94fS/wRLH+cwCgYIKoZIzj0EAwIw",
  "FTETMBEGA1UEAwwKYm9hdC5sb2NhbDAgFw0yNjEyMDQwNDA5MDRaGA8yMTI2MTEx",
  "MDA0MDkwNFowFTETMBEGA1UEAwwKYm9hdC5sb2NhbDBZMBMGByqGSM49AgEGCCqG",
  "SM49AwEHA0IABHB6q9duXZxAOXFIfn5nuggfAKyImcxYEliITZagur/POLCFMctt",
  "EuKpNZOE77rOJmkBfyEbhnQeEaRz0x7nJTqjajBoMB0GA1UdDgQWBBSwzW34WNCJ",
  "XwCju9E8O0kDCR+tPjAfBgNVHSMEGDAWgBSwzW34WNCJXwCju9E8O0kDCR+tPjAP",
  "BgNVHRMBAf8EBTADAQH/MBUGA1UdEQQOMAyCCmJvYXQubG9jYWwwCgYIKoZIzj0E",
  "AwIDRwAwRAIgNxmMU0LqH1HlLtAzIcs3Z4FS9oXT5Opq1Kbbn2nm7N4CIGVFZVnv",
  "O5Wc0ZtBWR8vTnGwmg1gBohSm47jZP/X76By",
  "-----END CERTIFICATE-----",
].join("\n");
const SELF_SIGNED_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgubJGz29o7nBim2q1",
  "3176QEq8XQigxHYtcpocosGW/l2hRANCAARweqvXbl2cQDlxSH5+Z7oIHwCsiJnM",
  "WBJYiE2WoLq/zziwhTHLbRLiqTWThO+6ziZpAX8hG4Z0HhGkc9Me5yU6",
  "-----END PRIVATE KEY-----",
].join("\n");

describe("certificateChain", () => {
  it("appends the chain's certificates the certificate file lacks", () => {
    assert.equal(
      certificateChain(LEAF, `${LEAF}\n${CA}\n`),
      `${LEAF}\n${CA}\n`,
    );
  });

  it("is the certificate alone without a chain", () => {
    assert.equal(certificateChain(`${LEAF}\n`), `${LEAF}\n`);
  });
});

describe("stageSignalkCertificate", () => {
  let root: string;
  let configPath: string;
  let dataDir: string;
  const staged = (file: string) => join(dataDir, TLS_DIR, file);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "grafana-tls-"));
    configPath = join(root, "signalk");
    dataDir = join(configPath, "plugin-config-data", "signalk-grafana");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(configPath, "ssl-cert.pem"), `${LEAF}\n`, {
      mode: 0o600,
    });
    writeFileSync(join(configPath, "ssl-key.pem"), KEY, { mode: 0o600 });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("copies Signal K's certificate with its chain and key", () => {
    writeFileSync(join(configPath, "ssl-chain.pem"), `${LEAF}\n${CA}\n`);
    const result = stageSignalkCertificate(configPath, dataDir);
    assert.deepEqual(result, { dir: join(dataDir, TLS_DIR) });
    assert.equal(readFileSync(staged(CERT_FILE), "utf8"), `${LEAF}\n${CA}\n`);
    assert.equal(readFileSync(staged(KEY_FILE), "utf8"), KEY);
  });

  it(
    "makes the copy readable by the container's group, not by everyone",
    { skip: process.platform === "win32" },
    () => {
      stageSignalkCertificate(configPath, dataDir);
      assert.equal(statSync(staged(CERT_FILE)).mode & 0o777, 0o640);
      assert.equal(statSync(staged(KEY_FILE)).mode & 0o777, 0o640);
      assert.equal(statSync(join(dataDir, TLS_DIR)).mode & 0o777, 0o750);
    },
  );

  it(
    "keeps the copy group-readable under a strict umask",
    { skip: process.platform === "win32" },
    () => {
      const previous = process.umask(0o077);
      try {
        stageSignalkCertificate(configPath, dataDir);
      } finally {
        process.umask(previous);
      }
      assert.equal(statSync(staged(KEY_FILE)).mode & 0o777, 0o640);
      assert.equal(statSync(join(dataDir, TLS_DIR)).mode & 0o777, 0o750);
    },
  );

  it("follows a renewed certificate", () => {
    stageSignalkCertificate(configPath, dataDir);
    const before = stagedCertificateDigest(dataDir);
    writeFileSync(join(configPath, "ssl-cert.pem"), `${CA}\n`, { mode: 0o600 });
    stageSignalkCertificate(configPath, dataDir);
    assert.equal(readFileSync(staged(CERT_FILE), "utf8"), `${CA}\n`);
    assert.notEqual(stagedCertificateDigest(dataDir), before);
  });

  it("removes an earlier copy when Signal K has no certificate", () => {
    stageSignalkCertificate(configPath, dataDir);
    rmSync(join(configPath, "ssl-key.pem"));
    assert.equal(stageSignalkCertificate(configPath, dataDir), null);
    assert.equal(existsSync(join(dataDir, TLS_DIR)), false);
    assert.equal(stagedCertificateDigest(dataDir), "");
  });
});

describe("fetchUnverified", () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    server = createServer(
      { cert: SELF_SIGNED_CERT, key: SELF_SIGNED_KEY },
      (req, res) => {
        if (req.url === "/empty") {
          res.writeHead(204).end();
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end('{"version":"13.3.2"}');
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  it("reads a Grafana answering with a certificate that names other hosts", async () => {
    await assert.rejects(fetch(`${base}/api/health`));
    const res = await fetchUnverified(`${base}/api/health`);
    assert.equal(res.ok, true);
    assert.deepEqual(await res.json(), { version: "13.3.2" });
  });

  it("answers a status without a body", async () => {
    const res = await fetchUnverified(`${base}/empty`);
    assert.equal(res.status, 204);
  });

  it("stops when the signal aborts", async () => {
    await assert.rejects(
      fetchUnverified(`${base}/api/health`, { signal: AbortSignal.abort() }),
    );
  });
});
