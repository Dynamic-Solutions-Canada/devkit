import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  defaultBackupsDir,
  installSiteFilesLines,
} from '../templates/install-site-files.mjs'

const INSTALLER = fileURLToPath(
  new URL('../templates/install-site-files.sh', import.meta.url),
)

// A fake `docker` records every call. FAKE_NGINX_TEST_STATUS lists one status per `nginx -t`, in
// order, the last one repeating, so a test can pass the pre-check and fail the test that follows.
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$*" in
  "exec "*" nginx -t")
    echo x >> "$FAKE_LOG.nginx-t"
    calls=$(wc -l < "$FAKE_LOG.nginx-t")
    read -ra statuses <<< "\${FAKE_NGINX_TEST_STATUS:-0}"
    index=$(( calls <= \${#statuses[@]} ? calls - 1 : \${#statuses[@]} - 1 ))
    # FAKE_LOSE_ON_TEST deletes the files it matches during that numbered test, to break a restore.
    if [[ -n \${FAKE_LOSE_ON_TEST:-} && $calls -eq \${FAKE_LOSE_ON_TEST%% *} ]]; then
      rm -f -- \${FAKE_LOSE_ON_TEST#* }
    fi
    exit "\${statuses[$index]}" ;;
  "exec "*" nginx -s reload")
    # FAKE_KILL_ON_RELOAD kills the installer outright, as a lost server would: no trap runs.
    [[ -z \${FAKE_KILL_ON_RELOAD:-} ]] || kill -KILL "$PPID"
    exit "\${FAKE_RELOAD_STATUS:-0}" ;;
esac
`

/**
 * Creates a fake server: an nginx folder with `conf.d`, a folder of sources to install, and the
 * fake docker on PATH. `install` runs the installer there and returns its result and calls.
 */
function server(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-site-install-'))
  t.after(() => {
    // A test may leave a source unreadable; make it removable again.
    chmodSync(path.join(root, 'sources'), 0o755)
    rmSync(root, { recursive: true, force: true })
  })
  const bin = path.join(root, 'bin')
  const nginx = path.join(root, 'nginx')
  const sites = path.join(nginx, 'conf.d')
  const sources = path.join(root, 'sources')
  for (const dir of [bin, sites, sources]) mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER)
  chmodSync(path.join(bin, 'docker'), 0o755)
  const log = path.join(root, 'calls.log')

  /** Writes a source file and returns its path. */
  function source(name, contents) {
    const file = path.join(sources, name)
    writeFileSync(file, contents)
    return file
  }

  /** Runs the installer with `args` and the fake docker; `env` sets FAKE_* behaviour. */
  function install(args, env = {}) {
    const result = spawnSync('bash', [INSTALLER, ...args], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, ...env },
    })
    return { ...result, calls: readCalls() }
  }

  /** Runs bash `lines` under the strict mode deploy scripts use. */
  function runLines(lines, env = {}) {
    const script = ['set -euo pipefail', ...lines, 'echo "after the install"']
    const result = spawnSync('bash', ['-c', script.join('\n')], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, ...env },
    })
    return { ...result, calls: readCalls() }
  }

  function readCalls() {
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  }

  return { root, nginx, sites, source, install, runLines }
}

const read = (file) => readFileSync(file, 'utf8')
const backupsIn = (fake) => path.join(fake.nginx, 'site-backups')

/** The standard arguments: install into conf.d, back up beside it. */
const target = (fake) => ['--dir', fake.sites, '--backups', backupsIn(fake)]

test('changed files are backed up, installed 644, tested and reloaded; unchanged ones are skipped', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'app.conf'), 'previous\n')
  writeFileSync(path.join(fake.sites, 'app.inc'), 'same\n')
  const result = fake.install([
    ...target(fake),
    '--file',
    fake.source('site', 'new\n'),
    'app.conf',
    '--file',
    fake.source('include', 'same\n'),
    'app.inc',
    '--file',
    fake.source('nested', 'nested\n'),
    'snippets/app.proxy',
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /app\.conf\n {2}snippets\/app\.proxy\n/)
  assert.doesNotMatch(result.stdout, /app\.inc/)

  assert.equal(read(path.join(fake.sites, 'app.conf')), 'new\n')
  assert.equal(read(path.join(fake.sites, 'snippets/app.proxy')), 'nested\n')
  assert.equal(statSync(path.join(fake.sites, 'app.conf')).mode & 0o777, 0o644)

  // Only the replaced file has a backup; the new one had nothing to keep.
  const backups = readdirSync(backupsIn(fake))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^app\.conf\.\d{8}T\d{6}Z$/)
  assert.equal(read(path.join(backupsIn(fake), backups[0])), 'previous\n')

  assert.deepEqual(result.calls, [
    'docker exec nginx nginx -t',
    'docker exec nginx nginx -t',
    'docker exec nginx nginx -s reload',
  ])
})

test('nothing changed means nothing touched: no backup, no test, no reload', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'app.conf'), 'same\n')
  const result = fake.install([
    ...target(fake),
    '--file',
    fake.source('site', 'same\n'),
    'app.conf',
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /already installed/)
  assert.deepEqual(result.calls, [])
  assert.ok(!existsSync(backupsIn(fake)))
})

test('a live configuration that already fails nginx -t is refused before anything changes', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'app.conf'), 'previous\n')
  const result = fake.install(
    [...target(fake), '--file', fake.source('site', 'new\n'), 'app.conf'],
    { FAKE_NGINX_TEST_STATUS: '1' },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /already fails nginx -t.*Nothing was changed/)
  assert.equal(read(path.join(fake.sites, 'app.conf')), 'previous\n')
  assert.ok(!existsSync(backupsIn(fake)))
  assert.deepEqual(result.calls, ['docker exec nginx nginx -t'])
})

test('a set that fails nginx -t is rolled back together: replaced files restored, new ones removed', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'app.conf'), 'previous site\n')
  writeFileSync(path.join(fake.sites, 'app.proxy'), 'previous proxy\n')
  const result = fake.install(
    [
      ...target(fake),
      '--container',
      'proxy',
      '--file',
      fake.source('site', 'new site\n'),
      'app.conf',
      '--file',
      fake.source('proxy', 'new proxy\n'),
      'app.proxy',
      '--file',
      fake.source('extra', 'new extra\n'),
      'extra.conf',
    ],
    { FAKE_NGINX_TEST_STATUS: '0 1 0' },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /failed nginx -t; the previous ones are back/)
  assert.doesNotMatch(result.stderr, /also fails/)

  assert.equal(read(path.join(fake.sites, 'app.conf')), 'previous site\n')
  assert.equal(read(path.join(fake.sites, 'app.proxy')), 'previous proxy\n')
  assert.ok(!existsSync(path.join(fake.sites, 'extra.conf')))
  assert.equal(readdirSync(backupsIn(fake)).length, 2)
  // The container is the one named, and nginx was never reloaded.
  assert.deepEqual(result.calls, [
    'docker exec proxy nginx -t',
    'docker exec proxy nginx -t',
    'docker exec proxy nginx -t',
  ])
})

test('a restore that still fails nginx -t says to check by hand', (t) => {
  const fake = server(t)
  const result = fake.install(
    [...target(fake), '--file', fake.source('site', 'new\n'), 'app.conf'],
    { FAKE_NGINX_TEST_STATUS: '0 1' },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /restored configuration also fails nginx -t/)
})

test('a restore that cannot put every file back still tries them all and says so', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'a.conf'), 'previous a\n')
  writeFileSync(path.join(fake.sites, 'b.conf'), 'previous b\n')
  const result = fake.install(
    [
      ...target(fake),
      '--file',
      fake.source('a', 'new a\n'),
      'a.conf',
      '--file',
      fake.source('b', 'new b\n'),
      'b.conf',
    ],
    {
      FAKE_NGINX_TEST_STATUS: '0 1 0',
      // a.conf's backup vanishes during the failing test, so only b.conf can be restored.
      FAKE_LOSE_ON_TEST: `2 ${backupsIn(fake)}/a.conf.*`,
    },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /could not all be restored.*Check .* by hand/)
  assert.doesNotMatch(result.stderr, /back in place/)
  assert.equal(read(path.join(fake.sites, 'b.conf')), 'previous b\n')
  assert.ok(!result.calls.some((call) => call.includes('reload')))
})

test('a stop partway through installing puts the files already replaced back', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'a.conf'), 'previous a\n')
  writeFileSync(path.join(fake.sites, 'b.conf'), 'previous b\n')
  const first = fake.source('a', 'new a\n')
  const second = fake.source('b', 'new b\n')
  // cmp cannot read it either, so it counts as changed; install then fails on it.
  chmodSync(second, 0o000)
  const result = fake.install([
    ...target(fake),
    '--file',
    first,
    'a.conf',
    '--file',
    second,
    'b.conf',
  ])
  chmodSync(second, 0o644)

  assert.notEqual(result.status, 0)
  assert.match(
    result.stderr,
    /stopped partway; the previous nginx files are back/,
  )
  assert.equal(read(path.join(fake.sites, 'a.conf')), 'previous a\n')
  assert.equal(read(path.join(fake.sites, 'b.conf')), 'previous b\n')
  // No reload is owed for files that were put back.
  assert.deepEqual(pendingIn(backupsIn(fake)), [])
  assert.ok(!result.calls.some((call) => call.includes('reload')))
})

test('a failed reload after a passing test keeps the new files and fails', (t) => {
  const fake = server(t)
  const result = fake.install(
    [...target(fake), '--file', fake.source('site', 'new\n'), 'app.conf'],
    { FAKE_RELOAD_STATUS: '1' },
  )
  assert.equal(result.status, 1)
  assert.equal(read(path.join(fake.sites, 'app.conf')), 'new\n')
  assert.doesNotMatch(result.stderr, /back in place/)
})

/** The calls a retry makes: the test, then the reload. */
const RETRY_CALLS = [
  'docker exec nginx nginx -t',
  'docker exec nginx nginx -s reload',
]

/** The markers in `dir` that say a reload is still owed. */
const pendingIn = (dir) =>
  readdirSync(dir).filter((name) => name.includes('.reload-pending.'))

/**
 * Installs `name` with `contents` on `fake`, and returns the result with only this run's calls.
 * `args` adds installer arguments, and `env` sets FAKE_* behaviour.
 */
function installOne(fake, name, contents, { env, args = [] } = {}) {
  rmSync(path.join(fake.root, 'calls.log'), { force: true })
  rmSync(path.join(fake.root, 'calls.log.nginx-t'), { force: true })
  const file = fake.source(`${name.replaceAll('/', '-')}.source`, contents)
  return fake.install([...target(fake), ...args, '--file', file, name], env)
}

test('a failed reload is retried, and reported, by the next run; later runs leave nginx alone', (t) => {
  const fake = server(t)
  const failed = installOne(fake, 'app.conf', 'new\n', {
    env: { FAKE_RELOAD_STATUS: '7' },
  })
  // Docker's own status is passed on, as before.
  assert.equal(failed.status, 7)
  assert.match(failed.stderr, /still runs its previous configuration/)

  // A retry that fails too is still owed, whether the test or the reload fails.
  const untested = installOne(fake, 'app.conf', 'new\n', {
    env: { FAKE_NGINX_TEST_STATUS: '1' },
  })
  assert.equal(untested.status, 1)
  assert.match(untested.stderr, /fails nginx -t/)
  assert.deepEqual(untested.calls, ['docker exec nginx nginx -t'])
  const again = installOne(fake, 'app.conf', 'new\n', {
    env: { FAKE_RELOAD_STATUS: '7' },
  })
  assert.equal(again.status, 7)
  assert.deepEqual(again.calls, RETRY_CALLS)

  const retried = installOne(fake, 'app.conf', 'new\n')
  assert.equal(retried.status, 0, retried.stderr)
  assert.match(retried.stdout, /earlier run[\s\S]*Reloaded nginx/)
  assert.deepEqual(retried.calls, RETRY_CALLS)
  assert.deepEqual(pendingIn(backupsIn(fake)), [])

  const settled = installOne(fake, 'app.conf', 'new\n')
  assert.equal(settled.status, 0)
  assert.match(settled.stdout, /nothing to do/)
  assert.deepEqual(settled.calls, [])
})

test('a run killed between the install and the reload is retried by the next run', (t) => {
  const fake = server(t)
  const killed = installOne(fake, 'app.conf', 'new\n', {
    env: { FAKE_KILL_ON_RELOAD: '1' },
  })
  assert.equal(killed.signal, 'SIGKILL')
  assert.equal(read(path.join(fake.sites, 'app.conf')), 'new\n')

  const retried = installOne(fake, 'app.conf', 'new\n')
  assert.equal(retried.status, 0, retried.stderr)
  assert.deepEqual(retried.calls, RETRY_CALLS)
})

test('a pending reload belongs to its own files and container', (t) => {
  const fake = server(t)
  const fail = { env: { FAKE_RELOAD_STATUS: '1' } }
  writeFileSync(path.join(fake.sites, 'other.conf'), 'other\n')
  installOne(fake, 'app.conf', 'new\n', fail)

  // Another repo's unchanged run, and the same file for another container, do not reload.
  assert.deepEqual(installOne(fake, 'other.conf', 'other\n').calls, [])
  const edge = { args: ['--container', 'edge'] }
  assert.deepEqual(installOne(fake, 'app.conf', 'new\n', edge).calls, [])

  // Nor does another repo's install settle it.
  assert.equal(installOne(fake, 'other.conf', 'changed\n').status, 0)
  assert.equal(pendingIn(backupsIn(fake)).length, 1)
  assert.deepEqual(installOne(fake, 'app.conf', 'new\n').calls, RETRY_CALLS)
})

test('a successful install of one file settles a reload pending for another in its set', (t) => {
  const fake = server(t)
  installOne(fake, 'snippets/app.proxy', 'proxy\n', {
    env: { FAKE_RELOAD_STATUS: '1' },
  })
  assert.equal(pendingIn(backupsIn(fake)).length, 1)
  const proxy = fake.source('proxy', 'proxy\n')
  const both = installOne(fake, 'app.conf', 'new\n', {
    args: ['--file', proxy, 'snippets/app.proxy'],
  })
  assert.equal(both.status, 0, both.stderr)
  assert.deepEqual(pendingIn(backupsIn(fake)), [])
})

test('a rollback keeps a reload that was already pending, and leaves none of its own', (t) => {
  const fake = server(t)
  const broken = { env: { FAKE_NGINX_TEST_STATUS: '0 1 0' } }
  assert.equal(installOne(fake, 'app.conf', 'broken\n', broken).status, 1)
  assert.deepEqual(pendingIn(backupsIn(fake)), [])

  // nginx never loaded the second version, so restoring it still owes the reload.
  installOne(fake, 'app.conf', 'second\n', { env: { FAKE_RELOAD_STATUS: '1' } })
  assert.equal(installOne(fake, 'app.conf', 'broken\n', broken).status, 1)
  assert.equal(read(path.join(fake.sites, 'app.conf')), 'second\n')
  assert.deepEqual(installOne(fake, 'app.conf', 'second\n').calls, RETRY_CALLS)
})

test('the Node helper stops on a failed reload and retries it on the next deploy', (t) => {
  const fake = server(t)
  const backups = path.join(fake.root, 'kept')
  const lines = installSiteFilesLines({
    files: [{ path: 'app.conf', contents: 'new\n' }],
    dir: fake.sites,
    backups,
  })
  assert.equal(fake.runLines(lines, { FAKE_RELOAD_STATUS: '1' }).status, 1)
  assert.equal(pendingIn(backups).length, 1)
  const retried = fake.runLines(lines)
  assert.equal(retried.status, 0, retried.stderr)
  assert.match(retried.stdout, /Reloaded nginx[\s\S]*after the install/)
  assert.deepEqual(pendingIn(backups), [])
})

test('arguments that could reach outside the install folder, or are incomplete, are refused', (t) => {
  const fake = server(t)
  const file = fake.source('site', 'new\n')
  mkdirSync(path.join(fake.sites, 'folder'))
  const cases = [
    [[...target(fake)], /at least one --file/],
    [['--backups', backupsIn(fake), '--file', file, 'a.conf'], /Set --dir/],
    [['--dir', fake.sites, '--file', file, 'a.conf'], /Set --backups/],
    [[...target(fake), '--file', file, '/etc/passwd'], /relative to --dir/],
    [[...target(fake), '--file', file, '../a.conf'], /relative to --dir/],
    [[...target(fake), '--file', file, 'x/./a.conf'], /relative to --dir/],
    [
      [...target(fake), '--file', file, 'a.conf', '--file', file, 'a.conf'],
      /named twice/,
    ],
    [[...target(fake), '--file', `${file}.missing`, 'a.conf'], /is not a file/],
    [[...target(fake), '--file', file, 'folder'], /exists and is not a file/],
    [
      ['--dir', fake.sites, '--backups', fake.sites, '--file', file, 'a.conf'],
      /must not be the install folder/,
    ],
    [[...target(fake), '--file', file], /needs a source and an installed path/],
    [[...target(fake), '--reload'], /Unknown argument: --reload/],
  ]
  for (const [args, message] of cases) {
    const result = fake.install(args)
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, message)
  }
  assert.deepEqual(readdirSync(fake.sites), ['folder'])
})

test('the Node helper stages the files, runs the installer, and cleans up', (t) => {
  const fake = server(t)
  const lines = installSiteFilesLines({
    files: [
      { path: 'app.conf', contents: "server { return 200 'it''s'; }\n" },
      { path: 'snippets/app.proxy', contents: Buffer.from([0x23, 0x0a]) },
    ],
    dir: fake.sites,
    failureNote: 'The containers are already updated.',
  })
  const result = fake.runLines([...lines, 'echo "staging: $site_staging"'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /after the install/)
  assert.equal(
    read(path.join(fake.sites, 'app.conf')),
    "server { return 200 'it''s'; }\n",
  )
  assert.equal(read(path.join(fake.sites, 'snippets/app.proxy')), '#\n')

  // The default backups folder is site-backups beside the install folder, and staging is gone.
  assert.equal(
    defaultBackupsDir('/srv/nginx/conf.d/'),
    '/srv/nginx/site-backups',
  )
  const staging = result.stdout.match(/staging: (.*)/)[1]
  assert.ok(!existsSync(staging))
})

test('the Node helper stops the caller with the installer status and its note', (t) => {
  const fake = server(t)
  writeFileSync(path.join(fake.sites, 'app.conf'), 'previous\n')
  const lines = installSiteFilesLines({
    files: [{ path: 'app.conf', contents: 'new\n' }],
    dir: fake.sites,
    backups: path.join(fake.root, 'kept'),
    container: 'edge',
    failureNote: 'The containers are already updated.',
  })
  const result = fake.runLines(lines, { FAKE_NGINX_TEST_STATUS: '0 1 0' })
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stdout, /after the install/)
  assert.match(
    result.stderr,
    /failed nginx -t[\s\S]*The containers are already updated\./,
  )
  assert.equal(read(path.join(fake.sites, 'app.conf')), 'previous\n')
  assert.equal(readdirSync(path.join(fake.root, 'kept')).length, 1)
  assert.ok(result.calls.every((call) => call.startsWith('docker exec edge ')))

  assert.throws(
    () => installSiteFilesLines({ files: [], dir: '/srv/nginx/conf.d' }),
    /at least one/,
  )
  assert.throws(
    () =>
      installSiteFilesLines({
        files: [{ path: 'big.conf', contents: Buffer.alloc(64 * 1024) }],
        dir: '/srv/nginx/conf.d',
      }),
    /too large to send inside one ssh command/,
  )
  assert.throws(
    () =>
      installSiteFilesLines({
        files: [{ path: 'a', contents: '' }],
        dir: 'conf.d',
      }),
    /absolute server path/,
  )
})

// --- Against a real nginx ---

/** The nginx image the shared proxy runs; the test needs only its `nginx -t`. */
const NGINX_IMAGE = 'nginx:1.29.8'

/** Runs docker, returning its result; never throws. */
function docker(...args) {
  return spawnSync('docker', args, { encoding: 'utf8' })
}

test(
  'against a real nginx, a failed reload is retried, a broken include rolls back every file and a broken live config is refused',
  {
    skip:
      process.env.DEVKIT_TEST_NGINX !== '1' &&
      'set DEVKIT_TEST_NGINX=1 to run against a scratch nginx container',
  },
  (t) => {
    // The folder is mounted read-only into a throwaway nginx with no network and a small memory
    // cap, and the installer reaches it through the real `docker exec`.
    const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-site-nginx-'))
    const sites = path.join(root, 'nginx', 'conf.d')
    const sources = path.join(root, 'sources')
    mkdirSync(sites, { recursive: true })
    mkdirSync(sources)
    chmodSync(root, 0o755)
    const name = `devkit-test-nginx-${randomBytes(4).toString('hex')}`
    t.after(() => {
      docker('rm', '-f', name)
      rmSync(root, { recursive: true, force: true })
    })

    writeFileSync(
      path.join(sites, 'default.conf'),
      'server { listen 80 default_server; return 444; }\n',
    )
    const started = docker(
      'run',
      '-d',
      '--name',
      name,
      '--network',
      'none',
      '--memory',
      '128m',
      '--memory-swap',
      '128m',
      '--mount',
      `type=bind,source=${sites},target=/etc/nginx/conf.d,readonly`,
      NGINX_IMAGE,
    )
    assert.equal(started.status, 0, started.stderr)

    const write = (file, contents) => {
      writeFileSync(path.join(sources, file), contents)
      return path.join(sources, file)
    }
    const install = (files) =>
      spawnSync(
        'bash',
        [
          INSTALLER,
          '--dir',
          sites,
          '--backups',
          path.join(root, 'nginx', 'site-backups'),
          '--container',
          name,
          ...files.flatMap(([source, installed]) => [
            '--file',
            source,
            installed,
          ]),
        ],
        { encoding: 'utf8' },
      )

    // A site and the proxy include it uses install together and pass.
    const site =
      'server { listen 80; server_name app.test; location / { include /etc/nginx/conf.d/app.proxy; return 200; } }\n'
    const good = install([
      [write('site', site), 'app.conf'],
      [write('proxy', 'add_header X-App yes;\n'), 'app.proxy'],
    ])
    assert.equal(good.status, 0, good.stderr)
    assert.match(good.stdout, /reloaded nginx/)

    // An empty pid file makes the real reload fail after a passing test. The next run, with the
    // same files, must make nginx serve them.
    const inContainer = (command) => docker('exec', name, 'sh', '-c', command)
    const served = () =>
      inContainer(
        "curl -s -o /dev/null -w '%{http_code}' -H 'Host: app.test' http://127.0.0.1/",
      ).stdout
    const waitUntilServed = (status) => {
      // A reload is graceful, so the old workers may answer for a moment.
      for (let attempt = 0; attempt < 50 && served() !== status; attempt += 1) {
        spawnSync('sleep', ['0.1'])
      }
      assert.equal(served(), status)
    }
    waitUntilServed('200')
    const moved = [
      [write('moved', site.replace('return 200', 'return 202')), 'app.conf'],
    ]
    inContainer('cp /run/nginx.pid /tmp/pid && : > /run/nginx.pid')
    const unloaded = install(moved)
    assert.notEqual(unloaded.status, 0)
    assert.match(unloaded.stderr, /reload failed/)
    assert.equal(served(), '200')
    inContainer('cat /tmp/pid > /run/nginx.pid')
    const retried = install(moved)
    assert.equal(retried.status, 0, retried.stderr)
    assert.match(retried.stdout, /retrying the reload/)
    waitUntilServed('202')
    assert.match(install(moved).stdout, /nothing to do/)
    assert.equal(install([[write('site', site), 'app.conf']]).status, 0)

    // A broken include fails nginx -t: both files go back, and the restore passes again.
    const bad = install([
      [write('site2', site.replace('return 200', 'return 201')), 'app.conf'],
      [write('proxy2', 'add_header X-App\n'), 'app.proxy'],
    ])
    assert.equal(bad.status, 1, bad.stdout)
    assert.match(bad.stderr, /previous ones are back in place/)
    assert.doesNotMatch(bad.stderr, /also fails/)
    assert.equal(read(path.join(sites, 'app.conf')), site)
    assert.equal(read(path.join(sites, 'app.proxy')), 'add_header X-App yes;\n')
    assert.equal(docker('exec', name, 'nginx', '-t').status, 0)

    // A live configuration broken by someone else is refused, and this install changes nothing.
    writeFileSync(path.join(sites, 'other.conf'), 'server {\n')
    const refused = install([
      [write('site3', site.replace('app.test', 'app2.test')), 'app.conf'],
    ])
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /already fails nginx -t/)
    assert.equal(read(path.join(sites, 'app.conf')), site)
  },
)
