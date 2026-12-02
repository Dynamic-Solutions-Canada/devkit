/**
 * The dev glue devkit generates into an app (D-045, SCRIPT-7): the runner, the lifecycle npm
 * scripts, the deploy script and the nginx file installer it uses, the edit guard, and a first
 * `compose.dev.yml`.
 *
 * Each output has an owner. devkit owns the whole runner file and exactly the npm script names
 * below; everything else in those files stays the app's and is never touched. `compose.dev.yml` is written once, when it does not exist, because its
 * environment list is the app's policy; after that devkit neither checks nor rewrites it.
 *
 * `planTemplates` decides what each owned output should contain, `writeTemplates` applies the plan,
 * and `checkTemplates` reports drift without writing, for the app's `validate` gate.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const templatesDir = fileURLToPath(new URL('../templates/', import.meta.url))

export const RUNNER_PATH = 'scripts/dev/run-dev.mjs'
export const COMPOSE_PATH = 'compose.dev.yml'
export const DEPLOY_PATH = 'scripts/deploy/deploy-over-ssh.mjs'
export const GUARD_PATH = 'scripts/hooks/generated-file-guard.mjs'
/** The nginx file installer: the server-side script, and the Node helper that sends it. */
export const SITE_INSTALL_SCRIPT_PATH = 'scripts/deploy/install-site-files.sh'
export const SITE_INSTALL_HELPER_PATH = 'scripts/deploy/install-site-files.mjs'
const CLAUDE_SETTINGS_PATH = '.claude/settings.json'

/** The Claude Code registration for the guard (AI-11): it only names the script. */
const GUARD_COMMAND = `"$CLAUDE_PROJECT_DIR"/${GUARD_PATH}`
const GUARD_HOOK = {
  matcher: 'Edit|MultiEdit|Write|NotebookEdit',
  hooks: [{ type: 'command', command: GUARD_COMMAND, timeout: 5 }],
}

/** The lifecycle npm scripts devkit owns (SCRIPT-7). `dev` is owned only with the runner. */
const LIFECYCLE_SCRIPTS = {
  'dev:background': 'npm run dev -- --background',
  'dev:down': 'npm run dev -- --down',
  'dev:cleanup': 'devkit cleanup --yes',
  'dev:doctor': 'devkit doctor',
  'dev:bootstrap': 'devkit bootstrap',
  'dev:host': 'devkit',
  // The app's own preparation (generated code, a shared build) goes in `dev:postprepare`.
  'dev:prepare-worktree':
    'devkit prepare && npm run --if-present dev:postprepare',
}
const RUNNER_SCRIPT = { dev: `devkit run node ${RUNNER_PATH}` }
const DEPLOY_SCRIPT = {
  'deploy:prod': `node --env-file-if-exists=.env ${DEPLOY_PATH}`,
}

/** Reads a JSON file, or returns `fallback` when it does not exist. */
function readJson(file, fallback) {
  if (!existsSync(file)) return fallback
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** Serialises JSON the way npm and Prettier both write it: two spaces and a final newline. */
function formatJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** The npm scripts devkit owns for this app, given its `generated` options. */
function ownedScripts(generated) {
  return {
    ...(generated.scripts && generated.runner ? RUNNER_SCRIPT : {}),
    ...(generated.scripts ? LIFECYCLE_SCRIPTS : {}),
    ...(generated.deploy ? DEPLOY_SCRIPT : {}),
  }
}

/**
 * Returns Claude Code settings with exactly one guard registration under `PreToolUse`, kept in
 * the place an earlier one held. Every other setting and hook stays as the app wrote it.
 */
function withGuardHook(settings) {
  const isGuard = (entry) =>
    entry?.hooks?.some((hook) => hook.command === GUARD_COMMAND)
  const preToolUse = settings.hooks?.PreToolUse ?? []
  const existing = preToolUse.findIndex(isGuard)
  const entries = preToolUse.filter((entry) => !isGuard(entry))
  entries.splice(existing === -1 ? entries.length : existing, 0, GUARD_HOOK)
  return {
    ...settings,
    hooks: { ...settings.hooks, PreToolUse: entries },
  }
}

/**
 * Works out every owned output for the app at `root`.
 *
 * Returns a list of `{ path, contents, current }`, where `contents` is what devkit would write and
 * `current` is what is there now (null when missing). Outputs devkit does not own for this app,
 * through an opt-out or an existing `compose.dev.yml`, are left out of the list.
 */
export function planTemplates({ root, generated }) {
  const plan = []

  /** Adds one output, reading what the file holds today. */
  function add(relative, contents, { executable = false } = {}) {
    const file = path.join(root, relative)
    const exists = existsSync(file)
    const current = exists ? readFileSync(file, 'utf8') : null
    const isExecutable = exists && (statSync(file).mode & 0o111) !== 0
    plan.push({ path: relative, contents, current, executable, isExecutable })
  }

  // package.json: set exactly the owned script names, keep everything else in place. A repo that
  // takes only outputs outside it, such as the site installer, needs no package.json.
  if (generated.scripts || generated.deploy) {
    const pkg = readJson(path.join(root, 'package.json'), null)
    if (!pkg)
      throw new Error(
        'devkit-init: run it from an app root with a package.json',
      )
    const scripts = { ...pkg.scripts, ...ownedScripts(generated) }
    add('package.json', formatJson({ ...pkg, scripts }))
  }

  if (generated.runner) {
    add(
      RUNNER_PATH,
      readFileSync(path.join(templatesDir, 'run-dev.mjs'), 'utf8'),
    )
  }

  if (generated.deploy) {
    add(
      DEPLOY_PATH,
      readFileSync(path.join(templatesDir, 'deploy-over-ssh.mjs'), 'utf8'),
    )
  }

  // The generated deploy installs its site file with these, and a repo with its own deploy can
  // take them alone through `siteInstall`. The script runs on a server, so it must be executable.
  if (generated.deploy || generated.siteInstall) {
    add(
      SITE_INSTALL_SCRIPT_PATH,
      readFileSync(path.join(templatesDir, 'install-site-files.sh'), 'utf8'),
      { executable: true },
    )
    add(
      SITE_INSTALL_HELPER_PATH,
      readFileSync(path.join(templatesDir, 'install-site-files.mjs'), 'utf8'),
    )
  }

  if (generated.guard) {
    // Claude Code runs the hook by its path, so it must be executable; without the bit the
    // hook errors, and a guard that fails open guards nothing.
    add(
      GUARD_PATH,
      readFileSync(path.join(templatesDir, 'generated-file-guard.mjs'), 'utf8'),
      { executable: true },
    )
    const settingsFile = path.join(root, CLAUDE_SETTINGS_PATH)
    add(
      CLAUDE_SETTINGS_PATH,
      formatJson(withGuardHook(readJson(settingsFile, {}))),
    )
  }

  // compose.dev.yml is the app's once it exists, so it is only ever created.
  if (generated.runner && !existsSync(path.join(root, COMPOSE_PATH))) {
    add(
      COMPOSE_PATH,
      readFileSync(path.join(templatesDir, 'compose.dev.yml'), 'utf8'),
    )
  }

  return plan
}

/**
 * True when `current` already holds `contents`, and an output that must be executable is. JSON
 * files compare by value, so an app's formatter may lay them out differently without counting as
 * drift.
 */
function matches(output) {
  const { path: relative, contents, current } = output
  if (current === null) return false
  if (output.executable && !output.isExecutable) return false
  if (!relative.endsWith('.json')) return current === contents
  return (
    JSON.stringify(JSON.parse(current)) === JSON.stringify(JSON.parse(contents))
  )
}

/** Writes every owned output that differs, and returns the paths it wrote. */
export function writeTemplates({ root, generated }) {
  const written = []
  for (const output of planTemplates({ root, generated })) {
    if (matches(output)) continue
    const file = path.join(root, output.path)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, output.contents)
    if (output.executable) chmodSync(file, 0o755)
    written.push(output.path)
  }
  return written
}

/**
 * Returns the paths whose owned contents differ from what this devkit version generates. A new
 * `compose.dev.yml` is not drift: once written it is the app's, so the check never asks for it.
 */
export function checkTemplates({ root, generated }) {
  return planTemplates({ root, generated })
    .filter((output) => output.path !== COMPOSE_PATH)
    .filter((output) => !matches(output))
    .map((output) => output.path)
}

/**
 * Lists what the app still has to provide for the generated files to work. The runner hands the
 * container over to `dev:container`, which only the app can write.
 */
export function templateWarnings({ root, generated }) {
  const pkg = readJson(path.join(root, 'package.json'), {})
  const warnings = []
  if (generated.runner && !pkg.scripts?.['dev:container']) {
    warnings.push(
      'add a `dev:container` npm script: the generated runner runs it inside the container to prepare the database and start the dev servers',
    )
  }
  return warnings
}
