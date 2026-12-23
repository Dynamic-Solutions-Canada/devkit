# devkit

devkit is the shared local development tooling for the web apps. It gives each Git checkout and worktree its own `*.localhost` hostname, application port, database container, and database volume, so several branches of one app, and several apps, run side by side on one machine. The editor stays on the host; project processes run in containers that mount the source tree. Apps install it as a dev dependency pinned to a git tag; it is never a runtime or production dependency.

```text
printstream        -> http://printstream.localhost
worktree fix-123   -> http://fix-123.printstream.localhost
game-is-up         -> http://game-is-up.localhost
```

By default, the only machine-wide service is Traefik on loopback port 80. It starts when the first routed project starts and is removed when the last route closes, allowing Docker Desktop to idle. Checkout stacks do not share Docker networks or databases. Inactive stacks keep only their named volumes.

## Add devkit to an app

Requires Node 22.12 or later on the 22 or 24 line. devkit is developed on the Node version in `.nvmrc`, but `engines.node` stays a range so apps still on Node 22 can install it with `engine-strict=true`. This is a deliberate, temporary exception to the exact-pin rule for a shared library; the range narrows to the exact fleet version once every app has moved to it.

```bash
npm install --save-dev github:Dynamic-Solutions-Canada/devkit#vX.Y.Z
npx devkit bootstrap
```

Replace `vX.Y.Z` with the latest release tag. Apps pin a tag, never a branch, so every change reaches them only through a pin bump.

Bootstrap installs the proxy and database Compose definitions under `~/.config/devkit` and writes the marker that enables Devkit. Devkit stays off inside containers, when `DEVKIT=0`, or before bootstrap. An app then opts in with a `devkit.config.mjs` and by calling `preflight()` from its dev runner, both described below.

### Project configuration

`devkit.config.mjs` contains only what cannot be derived from the checkout path:

```js
export default {
  ports: ['web'],
  database: {
    engine: 'postgres',
    version: '16-bookworm',
    name: 'my_app',
    // Opt in only when host-side tools need the checkout database.
    hostAccess: true,
  },
  migrationsTable: '_prisma_migrations',
  baselinePaths: ['data/uploads'],
  worktreeFiles: ['.env'],
  install: {
    command: ['npm', 'ci'],
    inputs: ['package.json', 'package-lock.json', '.nvmrc'],
    output: 'node_modules',
  },
  dependencies: [{ name: 'public-api', healthPath: '/api/_health' }],
  browser: { path: '/', healthPath: '/_health' },
  env: ({ database, url }) => ({
    CLIENT_ORIGIN: url,
    DATABASE_URL: database.url,
    VITE_DEV_PORT: '5173',
  }),
}
```

Application processes use fixed internal ports. The browser-facing port is published to the checkout-specific host port. `database.hostAccess` additionally publishes the database on a derived `127.0.0.1` port for host-side migration and validation tools; it is never exposed on the LAN.

### The dev runner

The host runner combines the Devkit database definition with the project's `compose.dev.yml`:

```js
import path from 'node:path'
import {
  checkoutCompose,
  checkoutComposeLifecycle,
  preflight,
} from '@dynamic-solutions-canada/devkit'

const teardown = process.argv.includes('--down')
const state = await preflight({ repoRoot, teardown })
const invocation = checkoutCompose(state, {
  projectDirectory: repoRoot,
  files: [path.join(repoRoot, 'compose.dev.yml')],
  env: {
    DEVKIT_WEB_PORT: String(state.ports.web),
    HOST_UID: String(process.getuid?.() ?? 1000),
    HOST_GID: String(process.getgid?.() ?? 1000),
  },
})
const lifecycle = checkoutComposeLifecycle(state, invocation)

if (teardown) process.exit(lifecycle.stop())
process.exit(await lifecycle.run(['up', '--remove-orphans']))
```

The lifecycle relays termination signals, removes the route, tears down the whole checkout stack, and removes the shared proxy after the final route closes. Named volumes are preserved. Pass `profiles` when profiled services also belong to the stack. Pass `teardown: true` to preflight for a `down` path so stopping a checkout does not start it first. Routes carry their runner's process identity, so the next lifecycle operation removes stale routes left by an abrupt process exit.

Only one development runner can own a checkout at a time. A second start fails before changing dependencies, containers, or routes; other worktrees still run independently. A killed runner's lease is recovered on the next start.

To leave development running after the terminal closes, pass `--background`:

```bash
npm run dev -- --background
npm run dev -- --down
```

Background mode detaches the same Node runner, keeps its arguments and environment, and writes its output to a log file (see [Logs](#logs)). The starting command reports the runner PID and log path after preflight succeeds; application readiness still depends on the project's startup and health checks. Startup failures return an error pointing to that log. `--down` gracefully stops the existing runner before tearing down its stack. Runners must forward that choice with `preflight({ repoRoot, teardown: true })` if arguments are consumed in another process; preflight recognizes `--down` in its own process automatically. Background mode can also be requested with `preflight({ repoRoot, background: true })`; it exits the invoking process after the child finishes preflight. It requires a Node file entry point and cannot be combined with teardown. Devkit's off switch still takes precedence over these options.

Starting development leaves the browser alone by default, even when `browser` is configured. Pass `--open` to the project's dev runner to request opening after its health check succeeds:

```bash
npm run dev -- --open
npm run dev -- --open=native
npm run dev -- --open=vscode
```

`--open` chooses the VS Code integrated browser when its window-scoped bridge is available, otherwise the operating system browser. An explicit `--open=vscode` reports an unavailable bridge instead of opening another browser. Existing VS Code terminals must be relaunched after the bundled bridge is installed or updated.

Preflight reads these arguments from its own process. Runners that consume arguments in another process must forward the choice as `preflight({ repoRoot, openBrowser: true })`, or use `openBrowser: 'native'` or `'vscode'`. Pass `false` to suppress opening for a particular call. `DEVKIT_OPEN_BROWSER=1` (or `native`/`vscode`) also opts in when a runner cannot forward arguments; command-line options take precedence. `DEVKIT_OPEN_BROWSER=0` leaves opening disabled.

### Generated dev files

`devkit-init` writes the dev glue every app would otherwise copy by hand, and keeps it current:

| Output                                            | What devkit owns                                                                                                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/dev/run-dev.mjs`                         | The whole file. Do not edit it.                                                                                                                                                                |
| `package.json`                                    | Exactly `dev` and the lifecycle scripts `dev:background`, `dev:down`, `dev:cleanup`, `dev:doctor`, `dev:bootstrap`, `dev:host` and `dev:prepare-worktree`. Every other script stays the app's. |
| `scripts/deploy/deploy-over-ssh.mjs`              | The whole file, and the `deploy:prod` script that runs it. See [Deploying](#deploying).                                                                                                        |
| `scripts/deploy/install-site-files.sh` and `.mjs` | Both whole files, written with the deploy script or alone through `siteInstall`. See [Installing nginx files on a server](#installing-nginx-files-on-a-server).                                |
| `scripts/hooks/generated-file-guard.mjs`          | The whole file, and its one `PreToolUse` registration in `.claude/settings.json`. See [Guarding generated files](#guarding-generated-files).                                                   |
| `compose.dev.yml`                                 | Nothing after the first write. It is created with a `node` service only when missing, and its environment list is the app's to complete.                                                       |

The container's `HOME` is `/tmp/devkit-home`, which nothing creates until npm first writes to it. If the app mounts anything under it, such as a named volume at `/tmp/devkit-home/.android` or a read-only `.ssh` bind mount, Docker creates `HOME` owned by root first, and `npm install` then fails with `EACCES`. Create it in the app's dev Dockerfile before such a mount: `RUN install -d -m 1777 /tmp/devkit-home`, adding the mount point (for example `/tmp/devkit-home/.android`) for a named volume so a new volume takes the same mode. It is world-writable, not owned by `node`, because the container runs as the host's user and group IDs.

The runner is the same in every app. On the host it does what [The dev runner](#the-dev-runner) shows; inside the container it runs the app's own `dev:container` npm script, which prepares the database and starts the dev servers (it sees `DEVKIT_FRESH=1` after `npm run dev -- --fresh`). With `--fresh`, preflight first drops this worktree's database and recreates it empty, without the baseline, so `dev:container` rebuilds it with the app's own migrations (`prisma migrate deploy`, not `db push --force-reset` or `migrate reset`, which Prisma 7 refuses from an AI agent) and its seed. `--fresh` refuses the primary checkout, as `devkit reset` does, because its database is the real dev data baselines come from; reset that one yourself with the app's own tooling, for example `prisma migrate reset`. A runner that consumes arguments in another process forwards the choice as `preflight({ repoRoot, fresh: true })`, and `DEVKIT_FRESH=1` also requests it. Stop signals reach that script. `devkit-init` warns when `dev:container` is missing.

The same pattern covers worktree setup: the owned `dev:prepare-worktree` runs `devkit prepare` and then the app's `dev:postprepare` script if it has one, for steps such as generating a database client or building a shared package. Put app steps there rather than editing `dev:prepare-worktree`.

Run `npm exec devkit-init` after adding devkit and after every pin bump, and commit what it changes. Add `"check:devkit": "devkit-init --check"` to the app's `validate`: it writes nothing and fails when a generated file is out of date or was edited. JSON files are compared by value, so a formatter may lay them out differently.

`devkit-init` replaces only what devkit generated. A whole file counts as devkit's when its leading comment says "Generated by devkit. Do not edit", as every one has since the first release that wrote them. An npm script cannot carry that, so it counts when it holds a value devkit writes. If a file or script it owns holds anything else, `devkit-init` writes nothing at all, names each one with the `generated` option that turns it off, and exits 1. Then either keep yours, by setting that option to `false` (an app script can also move to a name devkit does not own, such as `dev:container` or `dev:postprepare`), or replace it by naming the file: `devkit-init --replace scripts/dev/run-dev.mjs --replace package.json`. `--replace package.json` covers every script the refusal named. This includes a new app that already has its own `dev` script, and an owned script that was edited by hand. `.claude/settings.json` is merged rather than replaced, so it never blocks: the guard's registration is added and everything else is kept.

An app that needs its own version of an output opts out in `devkit.config.mjs`, and the check then ignores it:

```js
export default {
  // A hand-written runner also keeps its own `dev` script and compose file.
  generated: { runner: false },
}
```

`generated` takes `runner`, `scripts`, `deploy` and `guard`, each `true` by default, and `siteInstall`, `false` by default: set it for a repo with its own deploy that installs nginx files. A repo that takes only `siteInstall` needs no `package.json`. Like `devkit-test`, `devkit-init` needs no bootstrapped machine and runs on the Node that started it.

### Deploying

The generated `scripts/deploy/deploy-over-ssh.mjs` deploys the current commit to a server that holds a checkout of the app and runs it with Docker Compose. It imports nothing from devkit: devkit supplies the script and takes no part in a deploy. `npm run deploy:prod` runs it, loading `.env` when there is one.

It refuses to start unless the local tree is clean and `HEAD` is a freshly fetched `origin/main`, then runs `npm run validate` (`--skip-validate` skips it). On the server, in order, it:

1. refuses a checkout with tracked changes;
2. finds this checkout's running database container by its Compose labels (the service name and the checkout's folder), not through the compose files, so the lookup works on the deploy that first renames them. A docker error here stops the deploy; only no matching container counts as a first deploy with nothing to dump, and two matches are refused. It dumps the database from that container (`pg_dump`, or `mariadb-dump` when `database.engine` is `mariadb`), and stops unless the gzip file is intact and ends with the dump's completion line. An incomplete dump is deleted. The newest `backupsKept` dumps are kept. The backup folder is made private to the deploy user (700) and each dump is 600, since dumps hold every user's data. `--skip-backup` or `DEPLOY_BACKUP=0` skips this only when a dump exists another way.;
3. fast-forwards the checkout to `main`, and stops unless it landed on the commit validated locally; when the repo has a `.gitmodules`, it then runs `git submodule sync --recursive` and `git submodule update --init --recursive`, so a build that imports a submodule gets the pinned commit;
4. runs `docker compose up --build -d --wait`, and stops with the status and recent logs if a service is not healthy in time;
5. installs the nginx site file if it changed, with the [nginx file installer](#installing-nginx-files-on-a-server): the live configuration must already pass `nginx -t`, the previous file is copied to `site-backups/` beside the sites folder, the new one must pass `nginx -t`, and nginx reloads gracefully. A failed test puts the previous file back and fails the deploy. A failed reload fails the deploy too, and the next deploy retries it even if the file has not changed. The file is read from the local checkout, which is the commit being deployed, and sent with the server script;
6. prunes dangling images (`--no-prune` or `DEPLOY_PRUNE=0` skips it).

`--dry-run` runs the local refusals and prints the server script without running anything.

Before `compose up`, the script exports `DEPLOY_REVISION` (the commit validated locally) and `DEPLOY_VERSION` (`version` from `package.json`, or from the file `deploy.versionFrom` names, which must be set). Pass them to the image build in `compose.server.yml` so every image carries its OCI revision and version labels (CTR-1):

```yaml
services:
  app:
    build:
      context: .
      args:
        REVISION: ${DEPLOY_REVISION:-unknown}
        VERSION: ${DEPLOY_VERSION:-unknown}
```

```dockerfile
ARG REVISION=unknown
ARG VERSION=unknown
LABEL org.opencontainers.image.revision=$REVISION org.opencontainers.image.version=$VERSION
```

The server comes from the environment, usually the app's untracked `.env`:

| Variable                 | Default                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `DEPLOY_SSH_HOST`        | required                                                                                     |
| `DEPLOY_SSH_PORT`        | unset: the ssh config decides, so a host alias keeps its own `Port`                          |
| `DEPLOY_REPO_PATH`       | required: the checkout on the server                                                         |
| `DEPLOY_BACKUP_DIR`      | `.backups`, in the server checkout                                                           |
| `DEPLOY_NGINX_SITES_DIR` | required when `deploy.site` is set: the server's nginx sites folder, e.g. `/srv/nginx/sites` |
| `DEPLOY_NGINX_CONTAINER` | `nginx`                                                                                      |

What belongs to the app goes in `devkit.config.mjs`, all optional:

```js
export default {
  deploy: {
    databaseService: 'db', // the production database service
    composeFiles: ['compose.server.yml'], // compose.override.yml is added when the server has one
    backupsKept: 10,
    site: { source: 'nginx.server.conf', name: 'my-app.conf' }, // name defaults to <package name>.conf; null for no site
    healthWaitSeconds: 300,
    submodules: true, // false skips the submodule update
    versionFrom: 'package.json', // a workspace's package.json when the product version lives there
  },
}
```

An app that keeps its own deploy script sets `generated: { deploy: false }`, and `siteInstall: true` if it installs nginx files.

### Installing nginx files on a server

Every product that runs behind the shared nginx installs its own files into nginx's folder on the server. `scripts/deploy/install-site-files.sh` does that one way for all of them (CTR-8), so the steps cannot drift between repos. It runs on the server and takes the files to install, which install and roll back as one set:

```bash
install-site-files.sh --dir /srv/nginx/conf.d --backups /srv/nginx/site-backups [--container nginx] \
  --file <source> app.conf [--file <source> app.proxy ...]
```

`--file` takes a source on the server and its path relative to `--dir`, which may name a subfolder. In order, it:

1. compares each source with the installed file, and stops, changing nothing, when none differs. If an earlier run left a reload pending for one of them, it runs `nginx -t` and reloads nginx first, and says so;
2. refuses when the live configuration already fails `nginx -t`, so a failure afterwards can only come from these files;
3. copies each file about to be replaced to `--backups` as `<name>.<UTC time>`. Keep that folder out of anything nginx loads; `site-backups/` beside the sites folder is the convention. It also marks the reload as pending there;
4. installs every changed file, mode 644;
5. runs `nginx -t` in `--container` (default `nginx`). On failure it puts every replaced file back, removes the new ones, checks that the restored configuration passes, and exits 1 without reloading. On success it reloads nginx gracefully.

If it stops partway through steps 3 to 5 for any other reason, it puts the previous files back too, so the folder is never left half-changed for the next reload. It exits 0 when the files are installed or already were, 1 when nothing was installed, and 2 for a usage error. A reload that fails after a passing test exits non-zero (docker's status) and keeps the new files. It never deletes its sources: staging them, and cleaning up, is the caller's.

A failed reload, or a run killed before it, is never lost: the next run that names the same file retries the reload, even when no file differs. The record is an empty file in `--backups`, `.<name>.reload-pending.<hash>`, one for each installed file and container, so repos sharing one nginx do not affect each other's runs. It goes once the reload succeeds. A rollback removes only the records its own run made, so a reload that was already pending stays pending. Pass the same `--backups` folder and `--container` every time, or the pending reload is not found. A reload counts as successful when `nginx -s reload` exits 0; nginx's own log shows any problem it meets while applying the configuration.

How a deploy calls it depends on what the server has:

- **A checkout of the repo on the server:** run the generated copy from the checkout after it is updated, for example `bash scripts/deploy/install-site-files.sh --dir "$SITES" --backups "$(dirname "$SITES")/site-backups" --file nginx.server.conf app.conf`. Write a file that needs server values (a domain from the server's `.env`) to a temporary file first and pass that.
- **No checkout, from a shell deploy:** stream it, `ssh host bash -s -- --dir ... --file ... < scripts/deploy/install-site-files.sh`, after copying the files to a temporary folder on the server.
- **No checkout, from a Node deploy that sends one server script:** import `installSiteFilesLines` from the generated `scripts/deploy/install-site-files.mjs` beside it. It returns bash lines that carry the files and the installer inside the script, run the installer as its own process, remove the staged copies and, on failure, print the caller's `failureNote` and stop the script with the installer's status. The generated deploy uses it.

```js
import { installSiteFilesLines } from './install-site-files.mjs'

const lines = installSiteFilesLines({
  files: [{ path: 'app.conf', contents: readFileSync('nginx/app.conf') }],
  dir: '/srv/nginx/conf.d', // backups default to site-backups/ beside it
  container: 'nginx',
  failureNote: 'The app containers are already updated.',
})
```

A repo with no Node build can still take the generated files and their check. Give it a `devkit.config.mjs` with `generated: { runner: false, scripts: false, deploy: false, guard: false, siteInstall: true }`, run devkit-init at a pinned tag, `npx --yes --package github:Dynamic-Solutions-Canada/devkit#vX.Y.Z devkit-init`, and run the same command with `--check` in its gate. It needs no `package.json`.

### Guarding generated files

The generated `scripts/hooks/generated-file-guard.mjs` is a Claude Code `PreToolUse` hook that refuses an agent's edit to a generated file and tells it to change the generator and regenerate instead. A file counts as generated when its header says so (for example "Generated by devkit. Do not edit", which every file `devkit-init` writes carries) or when it sits under a folder listed in `scripts/hooks/generated-file-guard.json`:

```json
{ "generatedDirectories": ["apps/mobile/android"] }
```

That JSON file is the app's, and so is `scripts/hooks/README.md`, which says what each hook blocks. `devkit-init` owns only the script and its registration in `.claude/settings.json`; other settings and hooks there are kept. Shell commands, including the regeneration itself, are never inspected, and a failure in the guard lets the edit through with a message rather than blocking all editing. It is guidance during a session, not enforcement: anything that must never be committed belongs in a git hook.

### Waiting for the database and the Vite server block

Two small helpers replace code every app copied. Both need no bootstrapped machine.

`devkit-wait-for-db` waits until the database in `DATABASE_URL` accepts connections, for the app's `db:wait` script inside `dev:container`: `"db:wait": "devkit-wait-for-db"`. It knows the default PostgreSQL and MariaDB ports, never prints the password, and exits 1 after `DB_WAIT_TIMEOUT_MS` (default 60000), retrying every `DB_WAIT_RETRY_MS` (default 1000). From code, `waitForDatabase({ url })` does the same and resolves `{ ok, host, port }`.

`devkitViteServer(env)` from `@dynamic-solutions-canada/devkit/vite` returns the `server` options devkit's environment decides: the in-container port, the bind address the proxy can reach, the checkout's allowed hostnames, and a watcher that ignores `.worktrees/`. The app spreads it and keeps its own proxy:

```ts
import { devkitViteServer } from '@dynamic-solutions-canada/devkit/vite'

export default defineConfig(({ mode }) => {
  // loadEnv reads .env files only; devkit's values arrive through process.env, so they win.
  const env = { ...loadEnv(mode, repoRoot, 'VITE_'), ...process.env }
  return {
    server: {
      ...devkitViteServer(env),
      proxy: { '/api': { target: `http://localhost:${env.VITE_API_PORT}` } },
    },
  }
})
```

Vite loads its config for production builds too, so this module has no imports and no side effects, and its options only matter to `vite dev`. A build still needs devkit installed, which it already is wherever the app's dev dependencies are.

### Icons

`devkit-icons` sizes and packs a repo's SVG masters into every icon its platforms need, and `devkit-icons --check` (for `validate`) fails when a committed icon no longer matches its master. It draws nothing: the art is the masters in `assets/brand/`:

| Master              | Needed for                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `icon.svg`          | everything; text converted to outlines                                                              |
| `icon-maskable.svg` | web (`purpose: maskable`, art inside the central 80%)                                               |
| `icon-mono.svg`     | Windows (its light-taskbar form is this drawn dark) and Android (monochrome and notification icons) |

`assets/brand/icons.json` names the repo's targets and where their files go:

```json
{
  "background": "#17181D",
  "targets": {
    "web": { "dir": "apps/web/public", "appleTouchMaster": "icon" },
    "windows": {
      "images": "AppMSIX/Images",
      "ico": "App/Resources/App.ico",
      "tiles": false
    },
    "android": {
      "res": "android/app/src/main/res",
      "legacy": false,
      "play": true,
      "playPath": "store-assets/play/graphics/icon.png",
      "playMaster": "icon"
    }
  }
}
```

Every run also writes `assets/generated/icon-256.png` and `icon-512.png` for the README, website and promo catalog. The web target writes `icon.svg`, `icon-192.png`, `icon-512.png`, `maskable-icon-192.png`, `maskable-icon-512.png` and an opaque `apple-touch-icon.png`. The Windows target writes the MSIX logos at every scale, the `Square44x44Logo` target sizes in their plain, unplated and light-unplated forms, the `.ico` with all fifteen frames, and the 256 px `.png` beside it. With `"gameBarIcons": "<dir>"` it also writes an Xbox Game Bar widget's icons to that folder (the `Icons` folder in the widget's PublicFolder): `icon.targetsize-<size>.png` at 16, 20, 24, 32, 44 and 256 px from `icon.svg`, for Game Bar's dark theme, and `icon.light.targetsize-<size>.png` from `icon-mono.svg` drawn dark, for its light theme. All of them are transparent, because Windows draws its own plate. The Android target writes the adaptive vector icon, its monochrome layer and the notification icon (`ic_stat`), plus legacy launcher PNGs when `legacy` is true and the 512 px Play icon when `play` is true. The Play icon goes to `playPath`, `store-assets/play/graphics/icon.png` by default, so it never sits among the phone screenshots in `store-assets/play/`. `background` fills the opaque icons and the Android background layer. `appleTouchMaster` and `playMaster` choose the master for the iPhone and Play icons: `"icon"` by default, or `"maskable"` for full-bleed art on a surface that rounds its own corners. Either way the icon stays opaque on `background`, and `"maskable"` needs `icon-maskable.svg` even without the web target.

A repo with several Android apps sets `targets.android` to a list of these objects, one per app, each with its own `res` and options. Only one of them can keep the default `playPath`: two outputs on the same path fail rather than overwrite each other, so give a second Play app its own `playPath`, or set `play` to false for an app with no Play listing:

```json
"android": [
  { "res": "companion/src/main/res" },
  { "res": "lock/src/main/res", "play": false }
]
```

Any target entry can also draw from its own art with a `masters` block, for example `"masters": { "icon": "assets/brand/lock/icon.svg", "mono": "assets/brand/lock/icon-mono.svg" }`. Its keys are `icon`, `maskable` and `mono`, each a repo-relative path. A master it leaves out stays the shared one in `assets/brand/`, and `assets/generated/` always uses the shared `icon.svg`.

Android picks a resource by name from the most specific folder, so a same-named icon elsewhere in `res/` wins over the generated one. Capacitor's template ships `drawable-v24/ic_launcher_foreground.xml`, which beats the generated `drawable/ic_launcher_foreground.xml` on every device when `minSdk` is 24 or higher, plus `mipmap-*/ic_launcher_foreground.png` files. With `legacy` off, its `mipmap-*/ic_launcher.png` launcher PNGs still show on Android 7. When the Android target is configured, `devkit-icons` names every `drawable-*` or `mipmap-*` file called `ic_launcher`, `ic_launcher_round`, `ic_launcher_foreground`, `ic_launcher_background`, `ic_launcher_monochrome` or `ic_stat` that it did not write, plus a Play icon left at the old `store-assets/play/icon.png`. `--check` fails until they are gone. It never deletes them itself: remove the listed files with `git rm`. When `minSdk` is below 26, set `legacy` to true rather than deleting the launcher PNGs, because Android 7 has no other launcher icon to fall back to. The check reads only the configured `res` folders. When `res` is an overlay that a setup script copies into a generated, untracked Android project (one `npx cap add android` recreates), the check cannot see that project, and every regeneration brings the template's files back. That setup script must delete them after each copy: `drawable-v24/ic_launcher_foreground.xml`, every `mipmap-*/ic_launcher_foreground.png`, and, when `legacy` is false, every `mipmap-*/ic_launcher.png` and `mipmap-*/ic_launcher_round.png` that the overlay did not replace.

Android vectors need masters made only of `<path d fill>` elements, the shape outlined art usually takes; anything else (groups, transforms, gradients, strokes, other shapes) is refused with the element that stopped it.

The launcher layers scale a master's whole viewBox into the adaptive icon's central 66 dp, so the margin drawn into the master is kept. The notification icon is different: a status bar draws it very small, so `devkit-icons` measures the art in `icon-mono.svg` (the true extent of its paths, curves and arcs included) and scales that, longer side to 20 dp, centred in the 24 dp icon. The mono master can therefore keep the margin the launcher and Windows forms need without shrinking the notification icon, and it needs no separate notification master. Path data it cannot read (an unknown command, or a command with too few numbers) is refused, naming the master.

Rendering uses `@resvg/resvg-js`, which devkit does not install: add it to the repo as an exact dev dependency. A repo with no `node_modules` of its own (the Windows repos, through winui-app-kit's tools folder) sets `DEVKIT_ICONS_RENDERER_DIR` to a folder containing `node_modules/@resvg/resvg-js`, or to the package folder itself, and the renderer loads from there instead. The check compares bytes, so every machine must render with the same version.

### Third-party notices

`devkit-notices` writes one third-party notices file per deliverable: every package in the production dependency closure of what that deliverable ships, once each, sorted, with its declared licence, author, repository and the LICENSE, COPYING, NOTICE or UNLICENSE text it ships. `devkit-notices --check` builds them in memory and fails when a committed file is missing or out of date. List the deliverables in `devkit.config.mjs`:

```js
export default {
  notices: [
    {
      title: 'Example (web app and API server)',
      packages: ['apps/web', 'apps/api', 'packages/shared'],
      output: 'apps/web/public/THIRD-PARTY-NOTICES.txt',
    },
  ],
}
```

`packages` are repo-relative folders. Each is walked through `package-lock.json` (npm 7 or later): its own when it has one, otherwise the repo root's, where the folder must be a workspace. The walk follows `dependencies`, `optionalDependencies` and required peers, never `devDependencies` or optional peers, so a package only an optional peer and a dev dependency reach (TypeScript, as an optional peer of i18next) is not listed; it is listed when a shipped dependency needs it too. The file lists what the product needs, not every file in a hosted image: `npm prune --omit=dev` can leave such packages in a server image, unused. Names resolve to the nearest installed copy, overrides and `npm:` aliases list what is installed, an optional dependency for another platform is skipped, and a missing required one fails, so install the dependencies first. The repo's own packages (the root, its workspaces and `file:` links, anything not inside a `node_modules` folder) are never listed. Licence text is stored with LF line endings and entries are sorted by code point, so the file is the same on every machine and never contains an install path. A `SEE LICENSE IN <file>` licence includes that file.

Both commands fail on a package that declares no licence and ships no licence file, and on one that declares `UNLICENSED`. A private package the app may ship goes in that deliverable's `allow` list (`allow: ['@vendor/sdk']`); a name in `allow` that is no longer in the deliverable's dependencies fails too, so the list cannot go stale.

`--only <output>` (repeatable, with or without `--check`) processes just the deliverables with that `output`, for a CI job that installs only some of them or runs on another platform; an output that matches no deliverable fails.

Linux x64 is the canonical platform. Packages that exist for one platform only, such as `@esbuild/linux-x64` or `@rollup/rollup-linux-x64-gnu`, appear as they are installed there, so run `--check` on Linux x64, as WSL, CI and the production images do; another platform reports drift. A deliverable built for several architectures, such as an arm64 build beside the x64 one, takes its notices from the x64 closure: the arm64 build differs only in its native binary packages, and the app says so in its own docs.

Generate the files in the build that ships them and git-ignore them, rather than committing them. A committed file is stale as soon as a production dependency changes, so every Dependabot pull request fails `--check` until someone regenerates it; a generated one always lists what that build installed, and generation still fails on a package with no usable licence. Run it before the bundler copies the file, in the build and the dev server alike, so a link to it works in development too: in a web workspace, `"prebuild": "npm --prefix ../.. run notices"` and the same for `predev`. The command reads `devkit.config.mjs` from the current directory, so a workspace script runs it from the repo root, as that example does, and `--only` scopes a build to its own deliverable. A Docker build that runs it needs `devkit.config.mjs` copied in and devkit installed, which `npm ci` does when dev dependencies are installed. electron-builder only logs a missing `extraResources` file and carries on, so check that the packaged app contains the file. `--check` remains for a repo that still commits its files. Hand-written credits for software that is not an npm package stay in the app.

### Store heroes

`devkit-store-hero` draws a listing's first Store screenshot, the only one Store search shows, as a generated hero in every listing locale, and `devkit-store-hero --check` (for `validate`) fails when a committed hero no longer matches its inputs. It has two layouts:

| Layout       | What it shows                                                                                                                                                      | For                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `split`      | a brand-colour panel with the icon, name, accent bar, headline and optional subline on the left; the app's real window or flyout, whole and enlarged, on the right | apps whose main surface is a flyout or popup       |
| `brand-card` | icon, name, accent bar, headline and subline over a brand gradient, with the app's window faded in behind on the right when a capture is given                     | apps whose UI is setup that users rarely see again |

| `split` (`ja-JP`)                                                                                       | `brand-card` (`en-US`)                                                                                            |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| ![Split hero](docs/examples/store-hero/split/store-assets/microsoft/screenshots/ja-JP/00-hero-dark.png) | ![Brand card hero](docs/examples/store-hero/brand-card/store-assets/microsoft/screenshots/en-US/00-hero-dark.png) |

The hero is the first entry of a store's list in `store-assets/manifest.json`, with a `hero` block:

```json
{
  "size": "1366x768",
  "microsoft": [
    {
      "file": "screenshots/{locale}/00-hero-dark.png",
      "source": "raw/microsoft/00-flyout-dark.png",
      "theme": "dark",
      "hero": {
        "layout": "split",
        "icon": "assets/generated/icon-256.png",
        "primary": "#2563EB",
        "accent": "#10B981"
      },
      "caption": "...",
      "alt": "..."
    }
  ]
}
```

- `file` is under `store-assets/<store>/`, like every other entry, and must contain `{locale}`: each locale gets its own image.
- `source` is the raw capture under `store-assets/`, with the capture helper's `<name>.json` sidecar beside it. It may contain `{locale}` (`raw/microsoft/{locale}/00-flyout-dark.png`) so each locale's hero shows Windows and the app in that language. Every listing locale with its own record then needs its own capture: `--check` fails and names each one that is missing, as winui-app-kit's screenshot check does. While captures are being made, a plain run draws a missing locale from the en-US capture as a preview and warns. A capture without its sidecar is an error. The hero shows the whole window the sidecar records, never part of it. `hero.crop` (`[x, y, width, height]` in logical pixels, which are capture pixels at 100% display scale, so one crop serves every locale and scale) may widen that region, and is refused if it would cut the window. The one exception is a tall flyout in the `split` layout: with `"fade": "bottom"` beside it, `hero.crop` may cut the window's bottom edge (its top and sides stay whole), and the hero fades the UI out toward the cut so it clearly continues. Every other cut is still refused, and `fade` without a crop that really cuts the bottom fails. A capture taken at 200% display scale (sidecar `"scale": 200`) is drawn at its logical size, so the layout is the same as from a 100% capture, and looks sharper; locales may mix the two; a plain run says when a 100% capture is enlarged enough to look soft. `split` needs a capture; for `brand-card` it is optional.
- `hero.icon` is repo-relative, a `.png` or `.svg`. `primary` and `accent` are `#RRGGBB`: the panel or gradient is drawn from `primary`, the accent bar runs from `primary` to `accent`.
- `hero.textFreeFile` (split layout only) also draws one text-free image: the panel's brand gradient across the whole canvas with the same window, whole and enlarged, centred on it, and no icon, name, headline or subline. It is for a page, such as a product page on a website, that sets the name and headline in its own text above the image, and is always drawn from the en-US capture. Without the panel the window has the whole canvas, so a wide window is drawn larger than in the hero. The path is under `store-assets/<store>/` like `file`, has no `{locale}` (the image has no text, so one serves every locale), and is best kept out of `screenshots/` so it is never uploaded as a listing screenshot, for example `"textFreeFile": "text-free/00-hero-dark.png"`. It is the manifest's `size`, and `--check` covers it like the heroes.
- The output size is the manifest's `size` (1366 x 768 by default, up to 3840 x 2160, about 16:9), so the hero matches the listing's other screenshots. The PNG is 8-bit RGB without alpha, with unfiltered rows, the format winui-app-kit's screenshot renderer writes.

The text comes from the same store's `listings.json`. Every locale with its own record needs `heroHeadline`, and the command names every locale that lacks one before drawing anything. `heroSubline` is required for `brand-card`, and for `split` is set in every locale or none. A `copyFrom` locale reuses its target's image and needs neither. The app name is the locale's `title`. A `\n` in either field forces a line break; otherwise lines are broken at word boundaries and balanced. Japanese and Chinese break only between phrases, found by Google's [BudouX](https://github.com/google/budoux) (the same approach as CSS `word-break: auto-phrase`), so a particle or verb ending stays with its word ("すべてのプリンターと / プロジェクトを、", never "すべてのプリンター / とプロジェクトを、"); a phrase is kept whole like a word, so a headline may be set smaller than word breaks would allow, and when no size fits that way, it falls back to breaking between words. When balancing leaves a word alone on a line ("Your / reminders, one / click from the / Windows tray."), the same text is broken again into as many lines wherever keeps fewer words alone ("Your reminders, / one click / from the / Windows tray."), but never by running one sentence into the next on a line. The headline starts large and shrinks in steps until it fits above the bottom third of the image, which Microsoft reserves for overlays. When the largest size that fits still leaves a word alone ("Every printer, / every / project, on / every device."), the headline and subline go up to 15 percent smaller if that keeps the word with its neighbours, or leaves as many alone in fewer lines, and otherwise keep the larger size. If it still does not fit at the smallest size that reads on a 320 x 180 search card, the command fails and names the locale, so shorten it there.

Text is drawn in Noto Sans, and in Noto Sans CJK JP or SC for Japanese and Simplified Chinese (whose shared characters differ by region), because Segoe UI ships only with Windows and is absent from Linux, CI and containers. Other Chinese scripts and Korean fail until a font is pinned for them. The fonts (about 27 MB, SIL Open Font License) are downloaded from the upstream Noto repositories on first use, checked against pinned SHA-256 hashes, and kept in `~/.cache/devkit/fonts` (`%LOCALAPPDATA%\devkit\fonts` on Windows). Set `DEVKIT_FONTS_DIR` to use another folder, such as a CI cache, and run `devkit-store-hero --fetch-fonts` to fill it without drawing anything. System fonts are never used, so a machine's installed fonts cannot change a hero.

Rendering uses `@resvg/resvg-js`, found the same way as for [icons](#icons), including `DEVKIT_ICONS_RENDERER_DIR`. `--check` draws every hero in memory and compares its pixels with the committed file, so it needs the same renderer version and the fonts, but not Docker. It also fails on a hero file for a locale the listing no longer has, which a plain run only names. `--assets <dir>` reads a store-assets folder other than `store-assets/` at the repo root.

The renderer and fonts are pinned so that `--check` redraws the same pixels anywhere, but that is so far shown only on Linux x64 (WSL and CI); `check:icons` has relied on the same property for shapes, and a hero adds text, blur and image scaling. Japanese and Chinese line breaks come from the ICU data built into Node and from BudouX's models, pinned exactly in devkit's dependencies, so a Node update that changes ICU, or a devkit release that updates BudouX, can move a break; `--check` then reports the hero, and a plain run redraws it.

Two complete examples, with synthetic captures, are in `docs/examples/store-hero/`; the split one also draws a text-free image.

### Refusing secrets and oversized files at commit time

`devkit-precommit` is the shared pre-commit check. It refuses staged:

- signing material and keys: `*.pfx`, `*.p12`, `*.jks`, `*.der`, `*.cer`, `*.keystore`;
- environment files: `.env` and `.env.*`, except names ending in `.example`;
- anything under a `.secrets/` folder;
- text containing a PEM private key, wherever it was pasted;
- files over the size limit, 5 MB unless set.

It checks what is staged, not the working tree: names from the index, sizes and contents from the staged blobs. Deleted files are ignored, a rename is checked at its new path, and submodule pointers are skipped. It lists every problem and fails the commit. Run it from `lefthook.yml`, with the repo's policy on the run line:

```yaml
pre-commit:
  commands:
    forbidden-files:
      run: npx devkit-precommit --allow android/app/debug.keystore --max-size 5MB
```

`--allow <path>` (repeatable, an exact repo-relative path) lets one file through every check, such as the debug keystore Android builds share. `--allow-large <path>` exempts one file from the size limit only. `git commit --no-verify` still skips the hook, so the check stays fast and is a guard, not a wall. Like the other `devkit-*` commands it needs no bootstrapped machine.

### Running tests

`devkit-test` finds and runs every `node --test` file in the app, so a test added in a new folder runs without editing a script. Point the app's `test` script at it:

```json
"scripts": {
  "test": "devkit-test",
  "test:api": "devkit-test apps/api",
  "test:integration": "devkit-test --integration"
}
```

It walks the whole repository for `*.test.ts`, `*.test.tsx` and `*.test.mjs`, skipping `node_modules`, `dist`, `build`, `coverage`, `external`, `tmp` and every folder whose name starts with a dot (so `.worktrees/` and `.git/` are never searched). Symlinked folders are not followed. Paths narrow the search; arguments starting with `--` pass through to `node --test`, for example `devkit-test -- --test-concurrency=1`. TypeScript tests run with `--import tsx`, so the app needs `tsx` as a dev dependency; devkit does not provide it. Finding no test files is a failure, not a pass.

A Prisma app's unit tests usually import code that builds the Prisma client, which reads `DATABASE_URL` even when no test connects. Give the `test` script a placeholder so the unit run needs no database: `"test": "DATABASE_URL=postgresql://unit:unit@127.0.0.1:1/unit devkit-test"`. The port is deliberately one nothing listens on, so a unit test that does try to connect fails at once instead of reaching a real database.

Tests that need a database are named `*.integration.test.ts` (or `.tsx`, `.mjs`). The default run leaves them out, so `validate` needs nothing provisioned, and `devkit-test --integration` runs only those, one file at a time, because they share one database. Every test file belongs to exactly one of the two runs.

Two options in `devkit.config.mjs` cover the rest:

```js
export default {
  test: {
    // Folder names skipped at any depth, or repo-relative folder paths.
    ignore: ['android', 'ios'],
    // Extra file endings the default run leaves out.
    skipSuffixes: ['.e2e.test.ts'],
  },
}
```

Unlike the `devkit` commands, `devkit-test` needs no bootstrapped machine and does not switch Node through nvm: it runs on the Node that started it, so it works the same in CI and inside containers.

### Pinned host runtimes

Devkit CLI commands respect the current checkout's `.nvmrc`, including non-interactive worktree hooks. They select an already-installed runtime from `NVM_DIR` (default `~/.nvm`), put its tools first on PATH, and check exact npm pins in `package.json`. Installed nvm aliases are supported; exact versions make setup reproducible. Missing runtimes or conflicting pins stop before installs or infrastructure changes. Devkit never installs Node/npm or changes nvm's default.

Use `devkit run npm run dev` to select the runtime before a project runner starts. A worktree setup hook can run `devkit prepare` from the PATH link that `devkit bootstrap` creates when the new worktree has no dependencies yet; `prepare` selects the target worktree's runtime. Run dev, build and agent-hook commands through `devkit run` as well. Projects without `.nvmrc` retain their invoking runtime.

Library calls to `preflight`, `prepareDatabase` and `prepareCheckout` validate the executing runtime before preparing dependencies. They fail with an actionable message instead of replaying a runner that might already hold a checkout lease. Command entrypoints own runtime selection. A stale outer npm identity is cleared so preparation and startup use the same dependency fingerprint.

Host-side tools that need only the database can call `prepareDatabase({ repoRoot })`. It installs declared checkout dependencies, starts and provisions the database, and returns its loopback URL without starting the proxy, checking other projects, restoring data, or opening a browser.

## Commands

| Command                                                          | Purpose                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `devkit bootstrap`                                               | configure the machine proxy and database definitions; routing options are under [Remote development](#remote-development-and-an-existing-nginx-server) |
| `devkit prepare`                                                 | copy this checkout's `worktreeFiles` and install its dependencies, without starting anything                                                           |
| `devkit run <command> [arguments...]`                            | run host tooling with the checkout's pinned Node/npm                                                                                                   |
| `devkit doctor`                                                  | inspect this checkout's URLs, proxy, container, database, baseline, and dependencies                                                                   |
| `devkit snapshot`                                                | capture this checkout as the baseline for new worktrees                                                                                                |
| `devkit reset`                                                   | rebuild a worktree database from its baseline (`--empty` skips it)                                                                                     |
| `devkit prune`                                                   | find orphaned checkout database volumes (`--yes` removes them)                                                                                         |
| `devkit cleanup`                                                 | preview private linked-worktree resources; `--yes` permanently removes them                                                                            |
| `devkit infra`                                                   | start the proxy and current checkout database                                                                                                          |
| `devkit use [<dependency> <worktree> \| <dependency> --primary]` | show or choose which checkout of each dependency this checkout uses                                                                                    |
| `devkit nginx`                                                   | print nginx configuration for the configured machine domains                                                                                           |
| `devproxy add <name> <port>`                                     | route any host process through `<name>.localhost`                                                                                                      |
| `devproxy rm <name>`                                             | remove a route added with `devproxy add`                                                                                                               |
| `devproxy ls`                                                    | list every route and whether it is answering                                                                                                           |
| `devkit-test [--integration] [paths...]`                         | run the app's `node --test` files, or only its database tests; see [Running tests](#running-tests)                                                     |
| `devkit-init [--check \| --replace <path>]`                      | write or check the generated dev files; see [Generated dev files](#generated-dev-files)                                                                |
| `devkit-wait-for-db`                                             | wait until `DATABASE_URL` accepts connections; see [Waiting for the database](#waiting-for-the-database-and-the-vite-server-block)                     |
| `devkit-icons [--check]`                                         | write or check every icon size from the SVG masters; see [Icons](#icons)                                                                               |
| `devkit-store-hero [--check] [--assets <dir>]`                   | write or check the generated first Store screenshot in every listing locale; see [Store heroes](#store-heroes)                                         |
| `devkit-precommit [--allow <path>] [--max-size <n>]`             | refuse staged secrets, keys and oversized files; see [Refusing secrets](#refusing-secrets-and-oversized-files-at-commit-time)                          |

`devkit` with no command prints the full option list.

## Data and worktrees

Every checkout gets one private PostgreSQL or MariaDB server at `database:5432` or `database:3306`. The internal database name can therefore stay identical across worktrees. Port blocks and Compose project names are derived from checkout paths; no allocation registry or shared database profile exists.

`devkit snapshot` writes a portable SQL baseline under `~/.config/devkit/baselines`. A new worktree restores that dump before the project applies its migrations. `baselinePaths` can capture checkout-local files with the same baseline, and `worktreeFiles` copies allowlisted ignored config from the primary checkout only when missing.

Filesystem restore completion is recorded in `data/.devkit-baseline-restored`, only after a successful extraction. Files created by tests before the first start do not suppress restoration of the remaining baseline. Extraction never overwrites existing files. Existing checkouts without a receipt receive one non-overwriting restore; this does not replace identities they have already created. The receipt is excluded from snapshots. Remove it to retry a restore of missing files; removing `data/` also resets it. Refreshing the baseline does not reseed an already restored checkout.

`devkit prepare` is the dependency-only entry point for a newly created checkout. It copies the project's declared `worktreeFiles` and materializes its declared checkout-local install without starting Docker, a database, the proxy, or the application. It is safe to run repeatedly and is available from the PATH link created by bootstrap even when the checkout has no `node_modules` yet.

An `install` declaration makes the first preflight replace a missing, stale, or externally linked dependency tree with a checkout-local install. Devkit fingerprints the declared inputs, command, Node runtime, and invoking npm identity. Before installing, it moves any existing stale tree aside so npm cannot traverse borrowed links into a read-only checkout; a failed replacement restores the original tree. Devkit adds the short-lived backup pattern to Git's local exclude file automatically, so projects do not need to commit a tool-specific ignore rule. This lets a worktree start with shared dependencies while still guaranteeing that source-mounted containers receive a real local directory.

### Using a dependency's worktree

A declared dependency normally resolves to its project's primary checkout, such as `platform.localhost`. To test two branches together, point one checkout's dependency at a linked worktree of the other project:

```bash
devkit use platform bulk-email-pickup-limits   # use bulk-email-pickup-limits.platform.localhost
devkit use                                     # list each dependency, its checkout, and its health
devkit use platform --primary                  # go back to platform.localhost
```

The worktree name is the first part of that worktree's hostname, as shown by its `devkit doctor`. Git can name a worktree differently from its directory, so `devkit use` only accepts a worktree whose dev server is running, lists the running ones when the name does not match, and shows the directory and branch it selected. Startup repeats that line, so a surprising branch is visible. The choice applies only to the checkout where you ran the command, and takes effect on its next dev start: the startup health check, `devkit doctor`, and the `dependencyOrigins` passed to `env()` all use the selected worktree. A container that resolves dependency hostnames through `extra_hosts` should derive the hostname from `dependencyOrigins` rather than hard-coding it, and map it to `proxyAddress`, for example `"${PLATFORM_HOSTNAME}:${DEVKIT_PROXY_ADDRESS}"`.

The choice is stored under `~/.config/devkit/dependency-targets`, never in either repository, with the path of the checkout that made it. If that checkout moves, or a new worktree reuses a removed one's name, startup stops and asks you to choose again with `devkit use`, rather than guessing. `devkit cleanup --yes` removes it with the worktree's other private state. A damaged file stops startup and makes `devkit doctor` report the dependency as unknown, rather than silently falling back to the primary checkout; stopping a checkout still works.

### Removing a worktree

Keep ordinary `dev:down` non-destructive: it stops development and keeps the data. For permanent worktree removal, add `"dev:cleanup": "devkit cleanup --yes"` to the project's npm scripts, and run `devkit cleanup` first for a preview. Cleanup gracefully stops the checkout runner, removes its Compose-labelled containers and networks, releases its proxy route, and deletes its private database volume. It refuses primary checkouts and never removes the Git worktree itself, baseline snapshots, images, or shared caches.

Declare additional **private** volumes in `devkit.config.mjs`, for example:

```js
cleanup: {
  volumes: ['{project}_slicer-data', '{project}_slicer-work']
}
```

Names must start with `{project}-` or `{project}_`; cleanup also verifies each existing volume's Compose project label. Shared engine caches, CLI credentials, and other repositories' volumes must never appear here. Docker refuses removal of any volume still mounted by a container.

A worktree teardown hook can run `devkit cleanup --yes` from the PATH link that `devkit bootstrap` creates, so it works even when setup failed before installing dependencies.

## Remote development and an existing nginx server

Localhost remains the default domain. Machine settings in `~/.config/devkit/host.json` can add secondary domains and choose one for printed URLs, browser opening, dependency origins, and application environment values. The domain preference is machine configuration, so an app's own settings stay portable. Every configured domain routes to the same checkout; changing a preference does not change application ports, database names, volumes, or Compose project names. Once a secondary domain is preferred, `npm run dev` uses it while keeping the localhost aliases, and `devkit doctor` lists the checkout's preferred URL and each alternate.

For a host nginx server that already owns port 80:

```bash
devkit bootstrap --secondary-domain server.home --preferred-domain server.home \
  --proxy-port 8080 --public-port 80
devkit nginx --allow 192.168.2.0/24 > /tmp/devkit.conf
```

Install the generated file in nginx's `http` configuration, validate with `nginx -t`, and reload nginx. The generated rule preserves Host and WebSocket headers and disables response buffering. Exact nginx virtual hosts retain precedence, so an existing `speedtest.server.home` site can coexist with the wildcard. The base `server.home` site is not claimed by devkit. The generator permits loopback clients plus each subnet explicitly passed with `--allow`.

Clients need DNS for `*.server.home` pointing to the server's LAN IP, including nested names such as `fix-123.printstream.server.home`. The default localhost aliases still resolve to the browser machine; use the secondary domain from a remote browser. Rerunning bootstrap preserves the saved settings. Restart existing runners after changing routing settings so their routes, Vite allowed hosts, and application origins are refreshed. Existing permanent `devproxy` routes can be refreshed by repeating `devproxy add <name> <port>`.

On native Linux, checkout ports bound only to host loopback need Traefik's host networking mode. When nginx also runs in Docker, its loopback is separate from the host's. Bind Traefik to nginx's Docker bridge gateway, and use that private address as nginx's upstream. For example, if nginx's bridge gateway is `172.24.0.1`:

```bash
devkit bootstrap --secondary-domain server.home --preferred-domain server.home \
  --proxy-network host --proxy-bind-address 172.24.0.1 \
  --proxy-port 18080 --public-port 80
devkit nginx --allow 192.168.2.0/24 --allow 172.24.0.1 > /tmp/devkit.conf
```

Use your actual bridge gateway and client subnet. Host networking requires Docker's host networking support; bridge mode remains the default. IPv4 loopback (`127.0.0.1`) is always the required listener. IPv6 loopback (`::1`) and the selected private interface each run in a separate optional proxy container. A disconnected LAN, a stale saved address, or an unavailable IPv6 listener produces a warning and leaves IPv4 local routes working. No listener binds a wildcard interface. To run without IPv6, use `devkit bootstrap --proxy-ipv6 off`: devkit then removes the IPv6 proxy container and stops warning about it.

Localhost aliases always use HTTP and `proxyPort` directly, even when remote names use HTTPS or a different `publicPort`. For the example above, `http://app.localhost:18080` remains available while `http://app.server.home` continues to use nginx. Public preferred origins are preserved for application URLs and dependency origins; internal readiness checks use `127.0.0.1:proxyPort` with the public Host header, so remote DNS and TLS termination are not startup requirements.

After upgrading Devkit, the next startup or `devkit bootstrap` refreshes the managed proxy configuration, including machines with an older single-interface host listener. Existing route files and route leases remain compatible. Startup repairs the proxy before probing independently running dependency projects. `devkit doctor` checks required loopback HTTP and reports optional listener failures as warnings. To restore remote access after a network change, update the saved private address with `devkit bootstrap --proxy-bind-address <current-private-IP>` and check your secondary-domain DNS; this is independent of local startup.

The machine marker (`~/.config/devkit/host.json`, honoring `DEVKIT_CONFIG_DIR` and XDG) stores:

```json
{
  "enabled": true,
  "domain": "localhost",
  "secondaryDomains": ["server.home"],
  "preferredDomain": "server.home",
  "proxyPort": 18080,
  "publicPort": 80,
  "publicScheme": "http",
  "proxyNetwork": "host",
  "proxyBindAddress": "172.24.0.1"
}
```

Without `--preferred-domain`, secondary domains add aliases while localhost stays preferred. `--secondary-domain` can be repeated; providing it replaces the saved secondary-domain list. `preflight()` provides the preferred `url` and all configured `urls` (preferred first), also exposed as `DEVKIT_URL` and JSON-encoded `DEVKIT_URLS`. `proxyAddress` (also `DEVKIT_PROXY_ADDRESS`) is the address a container should map dependency hostnames to in Compose `extra_hosts`: the private bind address in host-network mode, where Docker's `host-gateway` does not reach the proxy, and `host-gateway` otherwise. The `domain` context value is the preferred suffix for constructing sibling service hostnames without a runtime dependency. Projects that enforce browser origins should use `urls` to populate their own allowlist if they need both origins for cross-origin requests or auth. Vite's allowed hosts include every configured checkout hostname automatically. Browser storage, cookies, and authentication registrations remain specific to each origin.

For HTTPS on nginx, set `--public-scheme https --public-port 443`. When generating the nginx file, also pass `--ssl-certificate` and `--ssl-certificate-key` with paths visible inside nginx. Certificates must be trusted by the browser and cover the configured names; a wildcard certificate covers one hostname level, so nested worktree names need additional coverage. Internal readiness checks use the private HTTP listener with the correct Host header and do not require LAN DNS or client CAs. Plain SSH sessions print the requested browser URL; VS Code Remote can use its existing client browser bridge.

## Logs

- **Foreground runs** write to the terminal that started them; devkit keeps no log file for them.
- **Background runs** (`--background`) append the runner's output to `<devkit config directory>/logs/<checkout slug>.log`, which is `~/.config/devkit/logs/` unless `DEVKIT_CONFIG_DIR` or `XDG_CONFIG_HOME` moves it. The file is created readable only by the user and is never rotated, so delete it when it grows.
- **The proxy** (Traefik) logs warnings and errors to its container output; read them with `docker logs` on the Traefik container. Access logging is off on purpose.

## Limits and gotchas

- Devkit is development tooling only. It does not deploy, run in CI, or take part in an app's production runtime.
- `devkit reset` refuses the primary checkout, and `devkit cleanup` refuses primary checkouts; both act only on linked worktrees.
- Only one runner owns a checkout at a time; start a second copy of the same checkout and it fails before changing anything.
- Devkit never installs Node or npm. A missing runtime named by `.nvmrc` stops startup with the `nvm install` to run.
- A permanent route created with `devproxy add` is also a proxy consumer. Traefik remains running until that route is removed with `devproxy rm`, even when no checkout projects are active.
- After the VS Code browser bridge is installed or updated, existing VS Code terminals must be relaunched before `--open=vscode` can find it.
- A wildcard TLS certificate covers one hostname level, so nested worktree names on a remote domain need their own coverage.
- Worktrees can live inside the main checkout at `.worktrees/<name>/`; devkit names and isolates each one from its git metadata, not its folder. Two things follow for the app. The primary checkout's containers mount the whole source tree, so its dev server, linters and test discovery must ignore `.worktrees/` (for Vite, `server.watch.ignored: ['**/.worktrees/**']`). And Node resolves packages by walking up parent folders, so a worktree without its own `node_modules` silently uses the primary checkout's; declare `install` in `devkit.config.mjs` so every worktree gets a local install.

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Dynamic Solutions.
