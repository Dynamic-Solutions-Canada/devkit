import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  checkTemplates,
  templateWarnings,
  writeTemplates,
} from '../src/app-templates.mjs'

const bin = fileURLToPath(new URL('../bin/devkit-init.mjs', import.meta.url))
const runnerTemplate = fileURLToPath(
  new URL('../templates/run-dev.mjs', import.meta.url),
)
const ALL = {
  runner: true,
  scripts: true,
  deploy: true,
  guard: true,
  siteInstall: false,
}

/** Creates a temporary app containing `files` (path to contents) and returns its root. */
function app(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-init-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(
      file,
      typeof contents === 'string'
        ? contents
        : `${JSON.stringify(contents, null, 2)}\n`,
    )
  }
  return root
}

const read = (root, relative) => readFileSync(path.join(root, relative), 'utf8')
const readJson = (root, relative) => JSON.parse(read(root, relative))

test('a fresh app gets the runner, lifecycle scripts and a first compose file', (t) => {
  const root = app(t, {
    'package.json': {
      name: 'app',
      scripts: {
        build: 'vite build',
        validate: 'npm test',
        test: 'devkit-test',
      },
    },
  })

  assert.deepEqual(writeTemplates({ root, generated: ALL }).sort(), [
    '.claude/settings.json',
    'compose.dev.yml',
    'package.json',
    'scripts/deploy/deploy-over-ssh.mjs',
    'scripts/deploy/install-site-files.mjs',
    'scripts/deploy/install-site-files.sh',
    'scripts/dev/run-dev.mjs',
    'scripts/hooks/generated-file-guard.mjs',
  ])
  assert.equal(
    read(root, 'scripts/dev/run-dev.mjs'),
    readFileSync(runnerTemplate, 'utf8'),
  )

  const scripts = readJson(root, 'package.json').scripts
  assert.equal(scripts.dev, 'devkit run node scripts/dev/run-dev.mjs')
  assert.equal(scripts['dev:down'], 'npm run dev -- --down')
  assert.equal(
    scripts['dev:prepare-worktree'],
    'devkit prepare && npm run --if-present dev:postprepare',
  )
  assert.equal(scripts.build, 'vite build')
  assert.equal(
    scripts['deploy:prod'],
    'node --env-file-if-exists=.env scripts/deploy/deploy-over-ssh.mjs',
  )

  // Running it again changes nothing, and the check agrees.
  assert.deepEqual(writeTemplates({ root, generated: ALL }), [])
  assert.deepEqual(checkTemplates({ root, generated: ALL }), [])
})

test('app-owned scripts survive, and only owned values are replaced', (t) => {
  const root = app(t, {
    'package.json': {
      scripts: {
        'dev:down': 'something old',
        'dev:fresh': 'devkit run node scripts/dev/run-dev.mjs --fresh',
        'dev:container': 'node scripts/dev/container.mjs',
      },
    },
  })
  writeTemplates({ root, generated: ALL })

  const scripts = readJson(root, 'package.json').scripts
  assert.equal(scripts['dev:down'], 'npm run dev -- --down')
  assert.equal(
    scripts['dev:fresh'],
    'devkit run node scripts/dev/run-dev.mjs --fresh',
  )
  assert.equal(scripts['dev:container'], 'node scripts/dev/container.mjs')
})

test("an existing compose.dev.yml is the app's and is never rewritten or checked", (t) => {
  const root = app(t, {
    'package.json': { scripts: {} },
    'compose.dev.yml': 'services: {}\n',
  })
  assert.ok(
    !writeTemplates({ root, generated: ALL }).includes('compose.dev.yml'),
  )
  assert.equal(read(root, 'compose.dev.yml'), 'services: {}\n')
})

test('the check reports drift in owned outputs and ignores JSON layout', (t) => {
  const root = app(t, { 'package.json': { scripts: {} } })
  writeTemplates({ root, generated: ALL })

  // Reformatting JSON is not drift.
  const pkg = readJson(root, 'package.json')
  writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg))
  assert.deepEqual(checkTemplates({ root, generated: ALL }), [])

  // Hand edits to the runner or an owned script are.
  writeFileSync(path.join(root, 'scripts/dev/run-dev.mjs'), '// edited\n')
  pkg.scripts['dev:doctor'] = 'edited'
  writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg))

  assert.deepEqual(checkTemplates({ root, generated: ALL }).sort(), [
    'package.json',
    'scripts/dev/run-dev.mjs',
  ])
})

test('opt-outs keep a hand-written runner, its dev script and compose file out of the plan', (t) => {
  const root = app(t, {
    'package.json': { scripts: { dev: 'node scripts/dev/custom.mjs' } },
  })
  const generated = {
    runner: false,
    scripts: true,
    deploy: false,
    guard: false,
    siteInstall: false,
  }
  writeTemplates({ root, generated })

  assert.ok(!existsSync(path.join(root, 'scripts/dev/run-dev.mjs')))
  assert.ok(!existsSync(path.join(root, 'compose.dev.yml')))
  assert.ok(!existsSync(path.join(root, 'scripts/deploy/deploy-over-ssh.mjs')))
  assert.ok(
    !existsSync(path.join(root, 'scripts/deploy/install-site-files.sh')),
  )
  assert.equal(readJson(root, 'package.json').scripts['deploy:prod'], undefined)
  assert.equal(
    readJson(root, 'package.json').scripts.dev,
    'node scripts/dev/custom.mjs',
  )
  assert.deepEqual(checkTemplates({ root, generated }), [])
  assert.deepEqual(templateWarnings({ root, generated }), [])
})

test('a repo with its own deploy can take only the site installer, without a package.json', (t) => {
  const root = app(t, {
    'README.md': 'An infrastructure repo with no Node build.\n',
  })
  const generated = {
    runner: false,
    scripts: false,
    deploy: false,
    guard: false,
    siteInstall: true,
  }

  assert.deepEqual(writeTemplates({ root, generated }).sort(), [
    'scripts/deploy/install-site-files.mjs',
    'scripts/deploy/install-site-files.sh',
  ])
  assert.ok(!existsSync(path.join(root, 'package.json')))
  // Run on a server by path or through bash, so it carries the executable bit.
  assert.ok(
    statSync(path.join(root, 'scripts/deploy/install-site-files.sh')).mode &
      0o100,
  )
  assert.deepEqual(checkTemplates({ root, generated }), [])

  writeFileSync(
    path.join(root, 'scripts/deploy/install-site-files.sh'),
    '# edited\n',
  )
  assert.deepEqual(checkTemplates({ root, generated }), [
    'scripts/deploy/install-site-files.sh',
  ])
})

test('the app is told when the runner has no dev:container script to hand over to', (t) => {
  const root = app(t, { 'package.json': { scripts: {} } })
  assert.match(templateWarnings({ root, generated: ALL })[0], /dev:container/)
})

test('devkit-init --check fails on drift and passes once devkit-init has run', (t) => {
  const empty = app(t, {})
  const root = app(t, { 'package.json': { scripts: {} } })
  const env = {
    PATH: process.env.PATH,
    NVM_DIR: empty,
    DEVKIT_CONFIG_DIR: empty,
  }
  const run = (...args) =>
    spawnSync(process.execPath, [bin, ...args], {
      cwd: root,
      encoding: 'utf8',
      env,
    })

  const before = run('--check')
  assert.equal(before.status, 1)
  assert.match(before.stderr, /scripts\/dev\/run-dev\.mjs/)

  assert.equal(run().status, 0)
  const after = run('--check')
  assert.equal(after.status, 0, after.stderr)
})

test('the runner template is valid JavaScript', () => {
  const result = spawnSync(process.execPath, ['--check', runnerTemplate], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
})

test('generated opt-outs in devkit.config.mjs merge with the defaults and are validated', async (t) => {
  const { loadProjectConfig } = await import('../src/project-config.mjs')
  const root = app(t, {
    'devkit.config.mjs': 'export default { generated: { runner: false } }\n',
  })
  assert.deepEqual((await loadProjectConfig(root)).generated, {
    runner: false,
    scripts: true,
    deploy: true,
    guard: true,
    siteInstall: false,
  })

  // devkit-init never writes paseo.json, and leaves one an app still has alone.
  const plain = app(t, {
    'package.json': { name: 'app', scripts: { test: 'devkit-test' } },
    'paseo.json': { worktree: { setup: 'kept' } },
    'devkit.config.mjs': 'export default {}\n',
  })
  const { generated } = await loadProjectConfig(plain)
  assert.ok(!writeTemplates({ root: plain, generated }).includes('paseo.json'))
  assert.deepEqual(checkTemplates({ root: plain, generated }), [])
  assert.deepEqual(readJson(plain, 'paseo.json'), {
    worktree: { setup: 'kept' },
  })

  // The retired Paseo option is rejected by name, whichever value an app left behind.
  for (const value of [true, false]) {
    const stale = app(t, {
      'devkit.config.mjs': `export default { generated: { paseo: ${value} } }\n`,
    })
    await assert.rejects(
      loadProjectConfig(stale),
      /`generated\.paseo` was removed along with Paseo support.*delete the `paseo` key/,
    )
  }

  const bad = app(t, {
    'devkit.config.mjs': 'export default { generated: { compose: false } }\n',
  })
  await assert.rejects(loadProjectConfig(bad), /`generated` may set only/)
})

test('the deploy block in devkit.config.mjs is validated', async (t) => {
  const { loadProjectConfig } = await import('../src/project-config.mjs')
  const good = app(t, {
    'devkit.config.mjs':
      "export default { deploy: { databaseService: 'db', backupsKept: 5, site: null } }\n",
  })
  assert.deepEqual((await loadProjectConfig(good)).deploy, {
    databaseService: 'db',
    backupsKept: 5,
    site: null,
  })

  for (const [deploy, message] of [
    ["{ branch: 'dev' }", /is not a deploy setting/],
    ['{ backupsKept: 0 }', /positive whole number/],
    ["{ composeFiles: ['/etc/compose.yml'] }", /repo-relative/],
    ["{ site: { name: 'app' } }", /ending in \.conf/],
    ["{ submodules: 'yes' }", /true or false/],
    ["{ versionFrom: '../package.json' }", /repo-relative/],
  ]) {
    const bad = app(t, {
      'devkit.config.mjs': `export default { deploy: ${deploy} }\n`,
    })
    await assert.rejects(loadProjectConfig(bad), message)
  }
})

test('the deploy template is valid JavaScript', () => {
  const template = fileURLToPath(
    new URL('../templates/deploy-over-ssh.mjs', import.meta.url),
  )
  const result = spawnSync(process.execPath, ['--check', template], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
})

test("the guard is registered once in .claude/settings.json, keeping the app's own settings and hooks", (t) => {
  const command = '"$CLAUDE_PROJECT_DIR"/scripts/hooks/generated-file-guard.mjs'
  const appHook = {
    matcher: 'Bash',
    hooks: [
      {
        type: 'command',
        command: '"$CLAUDE_PROJECT_DIR"/scripts/hooks/remind.mjs',
      },
    ],
  }
  const root = app(t, {
    'package.json': { scripts: {} },
    '.claude/settings.json': {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: {
        PreToolUse: [
          appHook,
          {
            matcher: 'Edit',
            hooks: [{ type: 'command', command, timeout: 30 }],
          },
        ],
        Stop: [appHook],
      },
    },
  })
  writeTemplates({ root, generated: ALL })

  const settings = readJson(root, '.claude/settings.json')
  assert.deepEqual(settings.permissions, { allow: ['Bash(npm test)'] })
  assert.deepEqual(settings.hooks.Stop, [appHook])
  assert.equal(settings.hooks.PreToolUse.length, 2)
  assert.deepEqual(settings.hooks.PreToolUse[0], appHook)
  assert.deepEqual(settings.hooks.PreToolUse[1], {
    matcher: 'Edit|MultiEdit|Write|NotebookEdit',
    hooks: [{ type: 'command', command, timeout: 5 }],
  })
  assert.deepEqual(checkTemplates({ root, generated: ALL }), [])
})

test('the guard hook is written executable, and the check catches a lost executable bit', (t) => {
  const root = app(t, { 'package.json': { scripts: {} } })
  writeTemplates({ root, generated: ALL })
  const guard = path.join(root, 'scripts/hooks/generated-file-guard.mjs')
  assert.equal(statSync(guard).mode & 0o777, 0o755)
  assert.deepEqual(checkTemplates({ root, generated: ALL }), [])

  chmodSync(guard, 0o644)
  assert.deepEqual(checkTemplates({ root, generated: ALL }), [
    'scripts/hooks/generated-file-guard.mjs',
  ])
  assert.deepEqual(writeTemplates({ root, generated: ALL }), [
    'scripts/hooks/generated-file-guard.mjs',
  ])
  assert.equal(statSync(guard).mode & 0o777, 0o755)
})
