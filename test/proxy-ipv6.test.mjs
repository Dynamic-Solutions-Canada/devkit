/** The machine setting that turns off devkit's IPv6 proxy container. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { normalizeHostRouting } from '../src/host-routing.mjs'
import { bootstrapSettings } from '../src/host-setup.mjs'
import { ensureProxy } from '../src/proxy.mjs'

const interfaces = {
  lo: [{ address: '127.0.0.1' }, { address: '::1' }],
}

/** Starts the proxy with Docker replaced by recorders, and returns what it asked for. */
function startWith(t, settings) {
  const directory = mkdtempSync(path.join(tmpdir(), 'devkit-ipv6-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const calls = { started: [], removed: [], warnings: [] }
  const record = (list) => (_project, _files, options) => {
    list.push(...options.services)
    return true
  }
  const config = {
    configDir: directory,
    infraDir: path.join(directory, 'infra'),
    routesDir: path.join(directory, 'routes'),
    infraProject: 'devkit-ipv6-test',
    ...settings,
  }
  const started = ensureProxy(config, {
    interfaces,
    start: record(calls.started),
    remove: record(calls.removed),
    warn: (message) => calls.warnings.push(message),
  })
  assert.equal(started, true)
  return calls
}

test('the IPv6 proxy starts by default where IPv6 loopback exists', (t) => {
  assert.deepEqual(startWith(t, {}).started, ['proxy', 'proxy-ipv6'])
})

test('turning IPv6 off removes its container without a warning', (t) => {
  const calls = startWith(t, { proxyIpv6: false })
  assert.deepEqual(calls.started, ['proxy'])
  assert.deepEqual(calls.removed, ['proxy-ipv6'])
  assert.deepEqual(calls.warnings, [])
})

test('bootstrap saves the IPv6 choice and keeps it on later runs', () => {
  const off = bootstrapSettings(['--proxy-ipv6', 'off'])
  assert.equal(off.proxyIpv6, false)
  assert.equal(bootstrapSettings([], off).proxyIpv6, false)
  assert.equal(bootstrapSettings(['--proxy-ipv6=on'], off).proxyIpv6, true)
  assert.throws(() => bootstrapSettings(['--proxy-ipv6', 'maybe']), /on or off/)
  assert.throws(
    () => normalizeHostRouting({ proxyIpv6: 'no' }),
    /true or false/,
  )
})
