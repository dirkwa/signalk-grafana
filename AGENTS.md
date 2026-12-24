# AGENTS.md

Notes for AI coding agents working on this repository. Human-facing usage and dashboard examples live in [README.md](README.md); this file is the orientation an agent needs before making non-trivial changes.

## What this is

A Signal K server plugin that runs Grafana in a Podman/Docker container and auto-provisions both QuestDB and Signal K datasources via YAML, so opening Grafana for the first time shows a working setup. The plugin itself does not embed Grafana — it delegates container lifecycle to a sibling plugin.

## Companion plugins (hard runtime dependencies)

The plugin will refuse to start without these — they are listed in `package.json` under `signalk.requires`:

- **signalk-container** — provides the global `__signalk_containerManager` API used to create networks, pull images, start/stop/exec containers, and detect runtime (Podman vs Docker, host vs containerized Signal K). All container ops in [src/index.ts](src/index.ts) go through it.
- **signalk-questdb** — provides the QuestDB time-series store at `sk-signalk-questdb:8812` on the shared network. The QuestDB datasource YAML (two entries on that one port: the official `questdb-questdb-datasource` as default, the postgres-type one kept under its original name/uid for existing dashboards) hard-codes that DNS name; if the user renames the QuestDB container, the QuestDB plugin's name must match `config.questdbContainerName`.

## File layout

- [src/index.ts](src/index.ts) — plugin entrypoint. Three responsibilities:
  1. `asyncStart(config)` — wait for `__signalk_containerManager`, ensure network, generate provisioning, recreate the container if its config-hash changed, start it, then exec the admin-password reset. The Grafana env passes `GF_PLUGINS_PREINSTALL=tkurki-signalk-datasource,questdb-questdb-datasource` so the Signal K and QuestDB datasource plugins install in the background on first boot — async on purpose: the sync variants (`GF_INSTALL_PLUGINS`, `GF_PLUGINS_PREINSTALL_SYNC`) are fatal at startup in Grafana >= 13, which crash-loops the container on an offline boat or a host with broken container DNS.
  2. `registerWithRouter(router)` — exposes `/api/status`, `/api/versions`, `/api/update/check`, `/api/update/apply`, `/api/set-password`. `/api/status` resolves the Signal K datasource UID by name then probes through the Grafana proxy at `/signalk` to report reachability + server version. The config panel polls it every 5s. `/api/set-password` writes the new password back into `currentConfig.adminPassword` so the probe keeps authenticating.
  3. `stop()` — best-effort container stop, clears `currentConfig`.
- [src/full-export.ts](src/full-export.ts) — the export signalk-backup reads: the `/api/full-export/*` routes and the same data offered in process under the PropertyValue `signalk-backup:exporters` (contract: signalk-backup's `docs/export-offers.md`), emitted once per server process from `start()`. signalk-backup calls the offer with no HTTP request, so the export works with security on. Both paths share the `open*` functions.
- [src/provisioning.ts](src/provisioning.ts) — generates `provisioning/datasources/*.yaml` under `app.getDataDirPath()`. Both datasources are YAML-provisioned. `resolveSignalkEndpoint(config)` parses `config.signalkUrl` with `new URL()`, preserves `http`/`https`, defaults to `http://host.containers.internal:${process.env.PORT}` when no override is set, and throws on non-http(s) schemes (catches typos like `htps://`).
- The `https` option uses `signalk-container-helper/tls`: `stageSignalkCertificate` copies Signal K's certificate, chain and key to `<dataDir>/tls` at `0640`; `index.ts` mounts it (via [src/mounts.ts](src/mounts.ts), like provisioning), sets `GF_SERVER_PROTOCOL=https` and starts the `ManagedContainer` with `readiness.tls`. `fetchUnverified` from the same entry is the plugin's own client for its Grafana, over http or https.
- [src/config/schema.ts](src/config/schema.ts) — typebox schema → Signal K admin UI form. Adding a config field starts here.
- [src/configpanel/PluginConfigurationPanel.js](src/configpanel/PluginConfigurationPanel.js) — React (19) panel rendered inside Signal K admin. JavaScript, not TypeScript; bundled by webpack ([webpack.config.cjs](webpack.config.cjs)) via `module federation` so React is shared with the host. The package is `"type": "module"`, so the remote is an **ESM container** (`experiments.outputModule`, `library: { type: "module" }`) — the server injects `<script type="module">` and the Admin UI dynamic-imports real `get`/`init` exports; a classic `var` remote fails with a misleading "webapp is not installed" error.
- [src/test/provisioning.test.ts](src/test/provisioning.test.ts) — `node:test`, no test framework. Tests run against the compiled `dist/` (`node --test 'dist/test/**/*.test.js'`), so a stale build is the most common test failure.

## Build, lint, test

```bash
npm run format     # prettier + eslint --fix
npm run build      # tsc + webpack
npm run build:all  # build + test
npm run ci-lint    # eslint + prettier --check (no auto-fix)
npm test           # node --test on dist/
```

There is no separate `npm run dev` — the plugin runs inside a real Signal K server (see "Local dev loop").

## Local dev loop

The plugin runs inside whichever Signal K server has `signalk-grafana` in its `node_modules`. In this repo's typical dev layout, a Signal K data dir (e.g. `~/.signalk-charts-docker`) symlinks `node_modules/signalk-grafana` → `~/dev/signalk-grafana`. After editing source:

1. `npm run build:all` — webpack writes `dist/`, tests run.
2. Reload the plugin. The Signal K admin API at `/skServer/plugins/<id>/config` saves config and triggers stop+start, but **does not reload the plugin code** — the server calls `stop()`/`start()` on the already-loaded module, and Node's ESM module cache (this package is `"type": "module"`) has no invalidation. To pick up code changes you must restart the Signal K _process_.
3. `curl http://127.0.0.1:<sk-port>/plugins/signalk-grafana/api/status` to confirm the new code is live.

## Debugging recipes

Inspect the running Grafana container directly — logs and on-disk plugin state often answer "why doesn't X work":

```bash
podman ps                                                  # find sk-signalk-grafana
podman logs sk-signalk-grafana | grep -iE 'tkurki|plugin'  # plugin load errors
podman exec sk-signalk-grafana ls /var/lib/grafana/plugins # what's actually installed
podman exec sk-signalk-grafana cat /etc/grafana/provisioning/datasources/questdb.yaml
```

Test datasource reachability from inside Grafana's network namespace:

```bash
podman exec sk-signalk-grafana wget -qO- http://host.containers.internal:<sk-port>/signalk
```

Probe Grafana's view of the datasources, and confirm the Signal K proxy hop works end-to-end:

```bash
curl -u admin:<pw> http://127.0.0.1:3001/api/datasources
curl -u admin:<pw> http://127.0.0.1:3001/api/datasources/proxy/uid/signalk/signalk
```

With the `https` option on and a Signal K certificate staged, Grafana answers only TLS on that port, and its certificate names the boat's hostnames, usually not `127.0.0.1`. Without a certificate, the plugin reports an error and Grafana stays on HTTP, so the checks above apply; `protocol` in the plugin's `/api/status` says which one is live. Verify the certificate against the CA that issued it (signalk-ssl's root) under a name it carries, or skip verification for a quick local check:

```bash
curl --cacert <ca.pem> --resolve <boat-host>:3001:127.0.0.1 -u admin:<pw> https://<boat-host>:3001/api/datasources
curl -k -u admin:<pw> https://127.0.0.1:3001/api/datasources
```

The plugin's own status endpoint surfaces the same probe result with the resolved upstream URL:

```bash
curl http://127.0.0.1:<sk-port>/plugins/signalk-grafana/api/status
```

## Gotchas

- **`host.containers.internal` works on `sk-network` for rootless Podman.** Don't assume the user-defined network breaks the magic hostname — netavark injects it. Verify before redesigning networking. (The earlier theory that the network was the problem turned out to be wrong; the actual issue was plugin load timing.)
- **The `tkurki-signalk-datasource` Grafana plugin is frontend-only.** Grafana's `/api/datasources/uid/<uid>/health` endpoint returns `{"messageId":"plugin.unavailable"}` for _any_ frontend-only datasource regardless of whether it works. Use the proxy path (`/api/datasources/proxy/uid/<uid>/signalk`) as the truthful reachability signal.
- **Grafana does not hot-reload plugins from disk.** Installing via `grafana cli plugins install` _after_ Grafana started leaves the plugin file on disk but unregistered until the next process restart. Prefer `GF_PLUGINS_PREINSTALL` (background installer, registers the plugin at runtime without a restart) over post-start CLI install; the sync variants are fatal at startup in Grafana >= 13 (see the `asyncStart` note above). Datasource provisioning is independent of plugin presence — the YAML-provisioned datasource record is created even while the plugin is still downloading (verified against Grafana 13 with an unreachable grafana.com), so provisioning needs no gating on the install.
- **The container is recreated when its config hash changes.** [src/index.ts](src/index.ts) hashes `{ tag, ports, env, networkMode }` and compares against `<dataDir>.container-hash`. Adding/changing an env var force-recreates on next plugin start, which is normally what you want — but means existing users see container churn whenever you touch this code.
- **`bindToAllInterfaces` controls only Grafana's host port mapping.** It has no effect on how Grafana reaches Signal K or QuestDB. Don't accept user reports that frame it as a Signal K reachability setting.
- **`process.env.PORT` inside `asyncStart` is the Signal K server's HTTP port.** That's why `host.containers.internal:${process.env.PORT}` is a sensible default for Signal K's URL: the plugin runs _inside_ the Signal K process, so its env reflects how Signal K was launched.
- **Never mount Signal K's own certificate files into the container.** Signal K refuses to start unless `ssl-key.pem` is `0600`, and Grafana runs as uid 472, so it cannot read them (`could not load SSL certificate: … permission denied`, while the container still shows as Up). The `0640` copy works in every mapping signalk-container produces: rootless Podman puts the host user's group at gid 0, which uid 472 belongs to; Docker and rootful Podman run Grafana as the host user, who owns the copy. Never `chown` or `:U`-mount the originals either, or Signal K loses its key.
- **The staged certificate is part of the recreate hash.** Grafana reads it only at boot, like provisioning. Without a staged certificate the hash is the same as before the option existed, so upgrading does not recreate every Grafana.
- **The plugin's calls to its own Grafana skip certificate verification.** They go to `127.0.0.1` or the container address, which the certificate does not name (signalk-ssl SANs are the boat's hostnames). `readiness.tls` reads `certificate !== null` on every start, so the one `ManagedContainer` follows the option being turned on and off.
- **`provisioning.test.ts` runs against `dist/`, not `src/`.** If you edit `src/test/provisioning.test.ts` and run `npm test` directly, you're running the previous compiled version. Use `npm run build:all`.

## Signal K device-token flow

Same shape as `mayara-server-signalk-plugin`. On `start()`, if the cached token at `${dataDir}/signalk-token` (mode 0600) is missing and `requestSignalkToken !== false`, the plugin POSTs `/signalk/v1/access/requests` with `clientId: "signalk-grafana"`, `permissions: "readwrite"`. It surfaces "Awaiting Signal K token approval" status, polls until decision, then on approval: writes the JWT, re-runs `generateProvisioning(dataDir, config, token)`, and explicitly removes + ensureRunning the grafana container so it re-reads provisioning at boot.

### Invariants

- **Explicit `containers.remove(...) + ensureRunning(...)` on approval, not just `ensureRunning(...)`.** Grafana only reads provisioning at startup. signalk-container's drift detection diffs the bind-mount _path_, not the file contents inside it — the provisioning mount path is the same before and after we rewrite the YAML, so `ensureRunning` alone is a no-op and the new token never reaches the running grafana process. The drift layer can't fix this — grafana is the one with the read-only-at-boot constraint, so the recreate has to be explicit here. Don't refactor this into a plain `ensureRunning` call thinking drift detection will pick up the file change.
- **Token via provisioned YAML, NOT via bind-mounted file or env var.** Grafana's datasource secret-store is the right place for a datasource credential. The `tkurki-signalk-datasource` reads `secureJsonData.token` server-side via its HTTP proxy route definition in `plugin.json`. mayara learned the bind-mount-token lesson the hard way (a 0600 host file is unreadable from inside the container when in-image UID ≠ host UID); grafana sidesteps the problem entirely by living inside Grafana's secret-store model. Don't bind-mount the token file into the grafana container.
- **`requestSignalkToken !== false` checks `undefined` as truthy.** Signal K does NOT inject schema `default` annotations into the runtime config object passed to `plugin.start()` (defaults only seed the admin-UI form). On first install with `{}` config, `config.requestSignalkToken` is `undefined`. The wiring treats that as the documented default `true`. Don't switch to `config.requestSignalkToken === true` — that breaks first-install on auto-enabled installs.
- **`readwrite` permission scope.** SK admin UI cannot widen permissions post-approval, only revoke + re-request. The datasource only reads today, but a future Grafana-alerting → SK-notification path would write — one ask up front beats a migration later. Same reasoning as mayara.
- **`tokenPollerCancelled` flag must be set in `stop()`.** Without it, the access-request poller can outlive the plugin and write a stale token after the plugin is torn down.

### Known limitation

Streaming queries on secured SK do not authenticate. The `tkurki-signalk-datasource` opens the WebSocket from the browser (`window.location.host`) where `secureJsonData.token` is not accessible by design — Grafana's `routes[].headers` apply to HTTP proxy requests only, not WS upgrades. Explore / history queries work; live-updating dashboards on secured SK do not. Tracked upstream at [tkurki/signalk-grafana-datasource#12](https://github.com/tkurki/signalk-grafana-datasource/issues/12) with three proposed fix paths (frontend-exposed token, cookie auth, switch streaming to HTTP polling) — left to the upstream maintainer to choose since it's a security-policy decision. Users hitting this should use the QuestDB datasource for live-updating panels (the intended architecture for the dirkwa signalk+questdb+grafana stack).

## Releases

release-please owns them. A push to master that carries a releasable commit (the `gate` job in [.github/workflows/release-please.yml](.github/workflows/release-please.yml)) opens or updates a `chore: release X.Y.Z` PR that bumps `package.json`. Merging that PR creates the tag and the GitHub Release, then dispatches [publish.yml](.github/workflows/publish.yml) on the tag, which runs `npm publish --provenance` through npm trusted publishing.

- **The commit type decides.** `feat` bumps minor, `fix`/`perf` patch, `!` or a `BREAKING CHANGE:` footer major; `build(deps)` releases too. `chore`, `docs`, `ci`, `test` and `build(deps-dev)` do not propose a release. A `Release-As: X.Y.Z` footer sets the version; ask Dirk before using one.
- **The notes are GitHub's generated ones**: every PR merged since the last tag, with its author and a link, sorted by label per [.github/release.yml](.github/release.yml). [label-by-title.yml](.github/workflows/label-by-title.yml) sets that label from the PR title, so the title must be a Conventional Commit that says what changed. There is no CHANGELOG.md.
- **Never merge a release PR without Dirk's approval.** That merge publishes to npm.
- **Pre-releases** (`vX.Y.Z-beta.N`, `vX.Y.Z-rc.N`) are tags pushed by hand; publish.yml creates their Release and publishes them under the `beta` dist-tag.
- **label-by-title runs on `pull_request_target`**, which GitHub blocks in public repos unless a policy allows it. The repo has one under Settings → Actions → Policies, scoped to that one file. That trigger runs with write access, so the workflow must never check out or run anything from the PR.

## Conventions

- **No comments restating what the code does** — Signal K maintainers and the project author dislike echo comments. Comments should explain _why_ something non-obvious is the way it is (e.g. "Grafana doesn't hot-reload, so we install via env var"), not narrate the diff.
- **Angular-style commit messages** (`fix(grafana): ...`, `feat(grafana): ...`, `docs(grafana): ...`). The PR title matches the commit subject.
- **Branch names use hyphens, not slashes.** Signal K maintainers' convention.
- **TypeScript is strict.** Don't add `as any` to silence errors — fix the type.
- **Don't write multi-line comment blocks or docstrings.** A short single-line comment for a non-obvious WHY is fine; everything else is noise.
