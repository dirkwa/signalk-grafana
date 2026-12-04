import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { join } from "node:path";

// Under the plugin's data dir; mounted into the container like provisioning.
export const TLS_DIR = "tls";
export const CERT_FILE = "cert.pem";
export const KEY_FILE = "key.pem";

// WHY 0640: Signal K's own files are 0600 and Grafana runs as uid 472, so it cannot read them. Rootless Podman maps the host group to gid 0, which uid 472 belongs to; Docker and rootful Podman run Grafana as the host user, which owns the copy.
const FILE_MODE = 0o640;
const DIR_MODE = 0o750;

const PEM_BLOCK =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

function pemBlocks(pem: string): string[] {
  return pem.match(PEM_BLOCK) ?? [];
}

// Signal K serves ssl-cert.pem and sends the certificates in ssl-chain.pem along with it (signalk-ssl writes leaf + CA there); Grafana takes the whole chain in one file.
export function certificateChain(cert: string, chain?: string): string {
  const blocks = pemBlocks(cert);
  for (const block of pemBlocks(chain ?? "")) {
    if (!blocks.includes(block)) blocks.push(block);
  }
  return `${blocks.join("\n")}\n`;
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function writeIfChanged(file: string, contents: string): void {
  if (readOptional(file) !== contents) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, contents, { mode: FILE_MODE });
    renameSync(tmp, file);
  }
  // WHY chmod: writeFileSync's mode is masked by the umask.
  chmodSync(file, FILE_MODE);
}

export interface StagedCertificate {
  // Host-side directory holding CERT_FILE and KEY_FILE.
  dir: string;
}

// Returns null, and removes an earlier copy, when Signal K has no certificate.
export function stageSignalkCertificate(
  configPath: string,
  dataDir: string,
): StagedCertificate | null {
  const cert = readOptional(join(configPath, "ssl-cert.pem"));
  const key = readOptional(join(configPath, "ssl-key.pem"));
  if (cert === undefined || key === undefined || pemBlocks(cert).length === 0) {
    removeStagedCertificate(dataDir);
    return null;
  }
  const chain = readOptional(join(configPath, "ssl-chain.pem"));
  const dir = join(dataDir, TLS_DIR);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
  writeIfChanged(join(dir, KEY_FILE), key);
  writeIfChanged(join(dir, CERT_FILE), certificateChain(cert, chain));
  return { dir };
}

export function removeStagedCertificate(dataDir: string): void {
  rmSync(join(dataDir, TLS_DIR), { recursive: true, force: true });
}

// Empty without a staged certificate, so the recreate hash of a plain-HTTP install stays what it was.
export function stagedCertificateDigest(dataDir: string): string {
  const cert = readOptional(join(dataDir, TLS_DIR, CERT_FILE));
  const key = readOptional(join(dataDir, TLS_DIR, KEY_FILE));
  if (cert === undefined || key === undefined) return "";
  return createHash("sha256")
    .update(cert)
    .update("\0")
    .update(key)
    .digest("hex");
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

// WHY unverified: only for the plugin's own calls to its Grafana container, and the certificate names the boat's hostnames, not 127.0.0.1 or the container address those calls use.
export function fetchUnverified(
  url: string,
  init: { signal?: AbortSignal } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: "GET", rejectUnauthorized: false, signal: init.signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 502;
          resolve(
            new Response(
              NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks),
              { status },
            ),
          );
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}
