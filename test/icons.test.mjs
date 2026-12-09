import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { Resvg } from '@resvg/resvg-js'

import {
  checkIcons,
  loadRenderer,
  planIcons,
  supersededIcons,
  writeIcons,
} from '../src/icons/index.mjs'

const devkitRoot = fileURLToPath(new URL('..', import.meta.url))
const bin = path.join(devkitRoot, 'bin/devkit-icons.mjs')

// A flat two-path mark: an ink square with a gold bar, the shape outlined art takes.
const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="#17181D" d="M0 0H100V100H0Z"/><path fill="#F7B733" d="M30 20H70V80H30Z"/></svg>'
const MASKABLE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="#17181D" d="M0 0H100V100H0Z"/><path fill="#F7B733" d="M38 28H62V72H38Z"/></svg>'
const MONO =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="#FFFFFF" d="M30 20H70V80H30Z"/></svg>'

const ALL_TARGETS = {
  background: '#17181D',
  targets: {
    web: { dir: 'apps/web/public' },
    windows: { images: 'AppMSIX/Images', ico: 'App/Resources/App.ico' },
    android: { res: 'android/app/src/main/res', legacy: true },
  },
}

/** A temporary repo with masters, a config, and devkit's resvg reachable as the repo's own. */
function repo(
  t,
  {
    config = ALL_TARGETS,
    masters = {
      'icon.svg': ICON,
      'icon-maskable.svg': MASKABLE,
      'icon-mono.svg': MONO,
    },
    renderer = true,
  } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-icons-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, 'assets/brand'), { recursive: true })
  writeFileSync(path.join(root, 'package.json'), '{}')
  writeFileSync(
    path.join(root, 'assets/brand/icons.json'),
    JSON.stringify(config),
  )
  for (const [name, svg] of Object.entries(masters)) {
    writeFileSync(path.join(root, 'assets/brand', name), svg)
  }
  if (renderer) {
    mkdirSync(path.join(root, 'node_modules/@resvg'), { recursive: true })
    symlinkSync(
      path.join(devkitRoot, 'node_modules/@resvg/resvg-js'),
      path.join(root, 'node_modules/@resvg/resvg-js'),
    )
  }
  return root
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(buffer) {
  return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)]
}

/** RGBA of one pixel of an output's SVG, rendered the way the generator renders it. */
function pixel(output, x, y) {
  const image = new Resvg(output.svg).render()
  const offset = (y * image.width + x) * 4
  return [...image.pixels.subarray(offset, offset + 4)]
}

test('every target writes the size tables from the masters', (t) => {
  const root = repo(t)
  const written = writeIcons(root)

  const sizes = {
    'assets/generated/icon-256.png': [256, 256],
    'apps/web/public/maskable-icon-512.png': [512, 512],
    'apps/web/public/apple-touch-icon.png': [180, 180],
    'AppMSIX/Images/SplashScreen.scale-200.png': [1240, 600],
    'AppMSIX/Images/Square44x44Logo.scale-125.png': [55, 55],
    'AppMSIX/Images/Square44x44Logo.targetsize-256_altform-lightunplated.png': [
      256, 256,
    ],
    'App/Resources/App.png': [256, 256],
    'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_round.png': [192, 192],
    'store-assets/play/graphics/icon.png': [512, 512],
  }
  for (const [file, size] of Object.entries(sizes)) {
    assert.ok(written.includes(file), file)
    assert.deepEqual(pngSize(readFileSync(path.join(root, file))), size, file)
  }

  // 4 logos x 5 scales + 14 target sizes x 3 forms + the .ico and its PNG.
  assert.equal(
    written.filter((file) => file.startsWith('AppMSIX/')).length,
    20 + 42,
  )
  assert.equal(
    readFileSync(path.join(root, 'apps/web/public/icon.svg'), 'utf8'),
    ICON,
  )
})

test('the .ico holds every frame Windows asks for, as PNG', (t) => {
  const root = repo(t)
  writeIcons(root)
  const ico = readFileSync(path.join(root, 'App/Resources/App.ico'))
  assert.equal(ico.readUInt16LE(2), 1)
  const count = ico.readUInt16LE(4)
  const frames = Array.from(
    { length: count },
    (_, index) => ico.readUInt8(6 + index * 16) || 256,
  )
  assert.deepEqual(
    frames,
    [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256],
  )
  const firstOffset = ico.readUInt32LE(6 + 12)
  assert.equal(ico.subarray(firstOffset + 1, firstOffset + 4).toString(), 'PNG')
})

test('Windows images stay transparent, opaque icons sit on the background, and the light form is dark', (t) => {
  const outputs = Object.fromEntries(
    planIcons(repo(t)).map((output) => [output.path, output]),
  )

  // The splash centres the art at half height on a transparent canvas.
  assert.equal(pixel(outputs['AppMSIX/Images/SplashScreen.png'], 0, 0)[3], 0)
  assert.deepEqual(
    pixel(outputs['apps/web/public/apple-touch-icon.png'], 0, 0),
    [0x17, 0x18, 0x1d, 255],
  )

  const light = pixel(
    outputs[
      'AppMSIX/Images/Square44x44Logo.targetsize-48_altform-lightunplated.png'
    ],
    24,
    24,
  )
  assert.ok(light[0] < 0x40 && light[3] === 255, `light form is dark: ${light}`)
  const plain = pixel(
    outputs['AppMSIX/Images/Square44x44Logo.targetsize-48.png'],
    24,
    24,
  )
  assert.deepEqual(plain.slice(0, 3), [0xf7, 0xb7, 0x33])

  // Round legacy launcher icons are clipped to a circle.
  assert.equal(
    pixel(
      outputs['android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_round.png'],
      0,
      0,
    )[3],
    0,
  )
})

test('gameBarIcons writes an Xbox Game Bar widget icon set, dark and light', (t) => {
  const config = {
    targets: {
      windows: {
        images: 'AppMSIX/Images',
        ico: 'App/Resources/App.ico',
        gameBarIcons: 'AppMSIX/Widget/Icons',
      },
    },
  }
  const root = repo(t, { config })
  const written = writeIcons(root)
  const widget = written.filter((file) => file.startsWith('AppMSIX/Widget/'))

  // Six sizes, each in the full and light forms.
  assert.equal(widget.length, 12)
  for (const size of [16, 20, 24, 32, 44, 256]) {
    for (const name of [
      `icon.targetsize-${size}.png`,
      `icon.light.targetsize-${size}.png`,
    ]) {
      const file = `AppMSIX/Widget/Icons/${name}`
      assert.ok(written.includes(file), file)
      assert.deepEqual(
        pngSize(readFileSync(path.join(root, file))),
        [size, size],
        file,
      )
    }
  }

  const outputs = Object.fromEntries(
    planIcons(root).map((output) => [output.path, output]),
  )
  assert.deepEqual(
    pixel(outputs['AppMSIX/Widget/Icons/icon.targetsize-44.png'], 22, 22).slice(
      0,
      3,
    ),
    [0xf7, 0xb7, 0x33],
  )
  const light = pixel(
    outputs['AppMSIX/Widget/Icons/icon.light.targetsize-44.png'],
    22,
    22,
  )
  assert.ok(light[0] < 0x40 && light[3] === 255, `light form is dark: ${light}`)

  // Without the option, a Windows target writes no widget icons.
  assert.ok(
    !planIcons(repo(t)).some((output) => output.path.includes('icon.light.')),
  )
})

test('gameBarIcons must be a path', (t) => {
  const config = {
    targets: {
      windows: { images: 'I', ico: 'A.ico', gameBarIcons: true },
    },
  }
  assert.throws(
    () => planIcons(repo(t, { config })),
    /targets\.windows\.gameBarIcons must be a path/,
  )
})

test('Android gets adaptive vector XML with the art in the central 66 dp', (t) => {
  const root = repo(t)
  writeIcons(root)
  const res = path.join(root, 'android/app/src/main/res')
  const foreground = readFileSync(
    path.join(res, 'drawable/ic_launcher_foreground.xml'),
    'utf8',
  )
  assert.match(foreground, /android:scaleX="0\.66"/)
  assert.match(foreground, /android:translateX="21"/)
  assert.match(
    foreground,
    /android:fillColor="#F7B733" android:pathData="M30 20H70V80H30Z"/,
  )
  assert.match(
    readFileSync(path.join(res, 'drawable/ic_launcher_monochrome.xml'), 'utf8'),
    /#FFFFFFFF/,
  )
  assert.match(
    readFileSync(path.join(res, 'mipmap-anydpi-v26/ic_launcher.xml'), 'utf8'),
    /<monochrome /,
  )
  assert.match(
    readFileSync(path.join(res, 'drawable/ic_launcher_background.xml'), 'utf8'),
    /#17181D/,
  )
})

/** The scale and offsets of a generated vector drawable's group. */
function vectorGroup(xml) {
  const read = (name) =>
    Number(new RegExp(`android:${name}="([^"]+)"`).exec(xml)[1])
  return {
    scale: read('scaleX'),
    scaleY: read('scaleY'),
    translateX: read('translateX'),
    translateY: read('translateY'),
  }
}

test('the notification icon fits the art, not the viewBox, into the central 20 dp', (t) => {
  const root = repo(t)
  writeIcons(root)
  const res = path.join(root, 'android/app/src/main/res')
  const stat = readFileSync(path.join(res, 'drawable/ic_stat.xml'), 'utf8')
  assert.match(stat, /android:width="24dp" android:height="24dp"/)
  assert.match(
    stat,
    /android:fillColor="#FFFFFFFF" android:pathData="M30 20H70V80H30Z"/,
  )

  // The mono art spans x 30..70 and y 20..80 of a 100-unit viewBox. Its longer side fills the
  // 20 dp live area and the shorter one is centred, whatever margin the master carries.
  const { scale, scaleY, translateX, translateY } = vectorGroup(stat)
  const near = (actual, expected) =>
    assert.ok(
      Math.abs(actual - expected) < 0.001,
      `${actual} is not ${expected}`,
    )
  assert.equal(scale, scaleY)
  near(20 * scale + translateY, 2)
  near(80 * scale + translateY, 22)
  near(30 * scale + translateX, 12 - 20 / 3)
  near(70 * scale + translateX, 12 + 20 / 3)

  // The themed launcher layer draws from the same master and keeps the master's margin.
  const monochrome = readFileSync(
    path.join(res, 'drawable/ic_launcher_monochrome.xml'),
    'utf8',
  )
  assert.deepEqual(vectorGroup(monochrome), {
    scale: 0.66,
    scaleY: 0.66,
    translateX: 21,
    translateY: 21,
  })
})

test('the notification icon is the same size however much margin the mono master has', (t) => {
  const config = {
    background: '#000000',
    targets: { android: { res: 'res', play: false } },
  }
  const stat = (mono) => {
    const root = repo(t, {
      config,
      masters: { 'icon.svg': ICON, 'icon-mono.svg': mono },
    })
    const output = planIcons(root).find(
      (candidate) => candidate.path === 'res/drawable/ic_stat.xml',
    )
    return vectorGroup(output.text)
  }
  // The same 40 by 40 mark, once filling its viewBox and once with a wide margin around it.
  const tight = stat(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><path fill="#FFFFFF" d="M0 0H40V40H0Z"/></svg>',
  )
  const padded = stat(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><path fill="#FFFFFF" d="M80 80H120V120H80Z"/></svg>',
  )
  assert.equal(tight.scale, 0.5)
  assert.equal(padded.scale, 0.5)
  assert.deepEqual([tight.translateX, tight.translateY], [2, 2])
  assert.deepEqual([padded.translateX, padded.translateY], [-38, -38])
})

test('a mono master whose path data cannot be read fails, naming the master', (t) => {
  const root = repo(t, {
    config: {
      background: '#000000',
      targets: { android: { res: 'res', play: false } },
    },
    masters: {
      'icon.svg': ICON,
      'icon-mono.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#FFFFFF" d="M0 0 L10"/></svg>',
    },
  })
  assert.throws(
    () => planIcons(root),
    /icon-mono\.svg has a "L" path command with too few numbers/,
  )
})

test('the check passes after writing, and names missing or changed files', (t) => {
  const root = repo(t)
  writeIcons(root)
  assert.deepEqual(checkIcons(root), [])

  writeFileSync(path.join(root, 'assets/generated/icon-256.png'), 'edited')
  rmSync(path.join(root, 'apps/web/public/icon-192.png'))
  assert.deepEqual(checkIcons(root).sort(), [
    'apps/web/public/icon-192.png',
    'assets/generated/icon-256.png',
  ])
})

test('a target that needs a missing master, an unknown target or a missing renderer fails clearly', (t) => {
  assert.throws(
    () => planIcons(repo(t, { masters: { 'icon.svg': ICON } })),
    /needs assets\/brand\/icon-maskable\.svg/,
  )
  assert.throws(
    () =>
      planIcons(
        repo(t, {
          config: { targets: { windows: { images: 'I', ico: 'A.ico' } } },
          masters: { 'icon.svg': ICON },
        }),
      ),
    /windows target needs assets\/brand\/icon-mono\.svg/,
  )
  assert.throws(
    () => planIcons(repo(t, { config: { targets: { ios: {} } } })),
    /unknown target "ios"/,
  )
  assert.throws(
    () => planIcons(repo(t, { config: { targets: { web: { dir: 'p' } } } })),
    /"background"/,
  )
  assert.throws(
    () => writeIcons(repo(t, { renderer: false })),
    /install @resvg\/resvg-js/,
  )
})

test('Android vectors accept paths written with closing tags', (t) => {
  const closed =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#000000" d="M0 0H10V10Z"></path></svg>'
  const root = repo(t, {
    config: {
      background: '#000000',
      targets: { android: { res: 'res', play: false } },
    },
    masters: { 'icon.svg': closed, 'icon-mono.svg': closed },
  })
  assert.ok(
    planIcons(root).some(
      (output) => output.path === 'res/drawable/ic_stat.xml',
    ),
  )
})

test('Android vectors refuse masters that are not flat paths', (t) => {
  const grouped =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="scale(2)"><path fill="#000" d="M0 0H10V10Z"/></g></svg>'
  const root = repo(t, {
    config: { background: '#000000', targets: { android: { res: 'res' } } },
    masters: { 'icon.svg': grouped, 'icon-mono.svg': MONO },
  })
  assert.throws(() => planIcons(root), /must be flat <path d fill> elements/)
})

test('devkit-icons --check fails before the icons exist and passes after devkit-icons', (t) => {
  const root = repo(t, {
    config: { background: '#17181D', targets: { web: { dir: 'public' } } },
  })
  const run = (...args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8' })
  assert.equal(run('--check').status, 1)
  assert.equal(run().status, 0)
  assert.equal(run('--check').status, 0)
  assert.ok(existsSync(path.join(root, 'public/apple-touch-icon.png')))
})

test('DEVKIT_ICONS_RENDERER_DIR loads the renderer from a tools folder or the package itself', (t) => {
  const appRoot = repo(t, { renderer: false })
  const realPackage = path.join(devkitRoot, 'node_modules/@resvg/resvg-js')

  // A tools folder with its own node_modules, as winui-app-kit installs.
  const tools = mkdtempSync(path.join(os.tmpdir(), 'devkit-icons-tools-'))
  t.after(() => rmSync(tools, { recursive: true, force: true }))
  mkdirSync(path.join(tools, 'node_modules/@resvg'), { recursive: true })
  symlinkSync(realPackage, path.join(tools, 'node_modules/@resvg/resvg-js'))

  assert.equal(
    typeof loadRenderer(appRoot, { DEVKIT_ICONS_RENDERER_DIR: tools }),
    'function',
  )
  assert.equal(
    typeof loadRenderer(appRoot, { DEVKIT_ICONS_RENDERER_DIR: realPackage }),
    'function',
  )
  assert.throws(
    () => loadRenderer(appRoot, {}),
    /set DEVKIT_ICONS_RENDERER_DIR/,
  )
  assert.throws(
    () => loadRenderer(appRoot, { DEVKIT_ICONS_RENDERER_DIR: appRoot }),
    /holds neither/,
  )

  // The whole command works from the tools folder in a repo with no node_modules.
  const result = spawnSync(process.execPath, [bin, '--check'], {
    cwd: appRoot,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, DEVKIT_ICONS_RENDERER_DIR: tools },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /do not match their masters/)
})

test('without the variable the renderer still comes from the repo', (t) => {
  const appRoot = repo(t)
  assert.equal(typeof loadRenderer(appRoot, {}), 'function')
})

/** Writes `contents` at a repo-relative path, creating its folder. */
function put(root, file, contents = 'x') {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  writeFileSync(path.join(root, file), contents)
}

test('the Play icon goes to graphics/ by default and to playPath when set', (t) => {
  const paths = (android) =>
    planIcons(
      repo(t, { config: { background: '#000000', targets: { android } } }),
    ).map((output) => output.path)

  assert.ok(
    paths({ res: 'res' }).includes('store-assets/play/graphics/icon.png'),
  )
  assert.ok(
    paths({ res: 'res', playPath: 'play/hi-res.png' }).includes(
      'play/hi-res.png',
    ),
  )
  assert.throws(
    () => paths({ res: 'res', playPath: 3 }),
    /targets\.android\.playPath must be a path/,
  )
})

test('supersededIcons names same-named Android icons devkit did not write, and the old Play icon', (t) => {
  const root = repo(t, {
    config: { background: '#000000', targets: { android: { res: 'res' } } },
  })
  writeIcons(root)
  assert.deepEqual(supersededIcons(root), [])

  // Capacitor's template files, an unrelated resource, and the pre-0.21.0 Play icon.
  put(root, 'res/drawable-v24/ic_launcher_foreground.xml')
  put(root, 'res/mipmap-hdpi/ic_launcher_foreground.png')
  put(root, 'res/mipmap-hdpi/ic_launcher.png')
  put(root, 'res/drawable/splash.png')
  put(root, 'res/values/ic_launcher_background.xml')
  put(root, 'store-assets/play/icon.png')

  assert.deepEqual(supersededIcons(root), [
    'res/drawable-v24/ic_launcher_foreground.xml',
    'res/mipmap-hdpi/ic_launcher.png',
    'res/mipmap-hdpi/ic_launcher_foreground.png',
    'store-assets/play/icon.png',
  ])
})

test('supersededIcons keeps legacy PNGs devkit writes and an old Play path still in use', (t) => {
  const root = repo(t, {
    config: {
      background: '#000000',
      targets: {
        android: {
          res: 'res',
          legacy: true,
          playPath: 'store-assets/play/icon.png',
        },
      },
    },
  })
  writeIcons(root)
  assert.deepEqual(supersededIcons(root), [])
})

test('devkit-icons names superseded files, and --check fails on them', (t) => {
  const root = repo(t, {
    config: { background: '#000000', targets: { android: { res: 'res' } } },
  })
  const run = (...args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8' })
  put(root, 'res/drawable-v24/ic_launcher_foreground.xml')

  const written = run()
  assert.equal(written.status, 0)
  assert.match(written.stderr, /res\/drawable-v24\/ic_launcher_foreground\.xml/)
  assert.ok(
    existsSync(path.join(root, 'res/drawable-v24/ic_launcher_foreground.xml')),
  )

  const checked = run('--check')
  assert.equal(checked.status, 1)
  assert.match(checked.stderr, /remove these files/)

  rmSync(path.join(root, 'res/drawable-v24'), { recursive: true })
  assert.equal(run('--check').status, 0)
})

test('appleTouchMaster and playMaster draw those icons from the maskable master', (t) => {
  /** Renders one planned output to raw pixels. */
  const pixels = (root, file) => {
    const output = planIcons(root).find((planned) => planned.path === file)
    return Buffer.from(new Resvg(output.svg).render().pixels)
  }
  const make = (web, android) =>
    repo(t, {
      config: { background: '#17181D', targets: { web, android } },
    })
  const plain = make({ dir: 'p' }, { res: 'res' })
  const maskable = make(
    { dir: 'p', appleTouchMaster: 'maskable' },
    { res: 'res', playMaster: 'maskable' },
  )

  for (const file of [
    'p/apple-touch-icon.png',
    'store-assets/play/graphics/icon.png',
  ]) {
    assert.notDeepEqual(pixels(plain, file), pixels(maskable, file), file)
  }
  assert.throws(
    () =>
      planIcons(make({ dir: 'p', appleTouchMaster: 'mask' }, { res: 'res' })),
    /targets\.web\.appleTouchMaster must be "icon" or "maskable"/,
  )
  const noMaskable = repo(t, {
    config: {
      background: '#17181D',
      targets: { android: { res: 'res', playMaster: 'maskable' } },
    },
    masters: { 'icon.svg': ICON, 'icon-mono.svg': MONO },
  })
  assert.throws(
    () => planIcons(noMaskable),
    /needs assets\/brand\/icon-maskable\.svg/,
  )
})

test('two outputs on one path fail instead of overwriting each other', (t) => {
  const root = repo(t, {
    config: {
      background: '#17181D',
      targets: {
        web: { dir: 'public' },
        android: { res: 'res', playPath: 'public/icon-512.png' },
      },
    },
  })
  assert.throws(
    () => planIcons(root),
    /more than one output writes public\/icon-512\.png/,
  )
})

/** Two Android apps sharing the masters, only the first with a Play icon, as phonelock has. */
const TWO_APPS = {
  background: '#17181D',
  targets: {
    android: [
      { res: 'parent/res' },
      { res: 'lock/res', play: false, legacy: true },
    ],
  },
}

test('the single-object Android target plans exactly what a one-entry list plans', (t) => {
  const single = { res: 'res', legacy: true, playPath: 'play/icon.png' }
  const plan = (android) =>
    planIcons(
      repo(t, { config: { background: '#000000', targets: { android } } }),
    )
  assert.deepEqual(plan([single]), plan(single))
})

test('a list of Android targets writes each app, with options per app', (t) => {
  const root = repo(t, { config: TWO_APPS })
  const paths = writeIcons(root)

  for (const res of ['parent/res', 'lock/res']) {
    assert.ok(paths.includes(`${res}/mipmap-anydpi-v26/ic_launcher.xml`))
    assert.ok(paths.includes(`${res}/drawable/ic_stat.xml`))
  }
  assert.ok(!paths.some((file) => file.startsWith('parent/res/mipmap-hdpi')))
  assert.ok(paths.includes('lock/res/mipmap-hdpi/ic_launcher.png'))
  assert.equal(
    paths.filter((file) => file === 'store-assets/play/graphics/icon.png')
      .length,
    1,
  )
  assert.deepEqual(checkIcons(root), [])
})

test('the check names a stale file in the second app', (t) => {
  const root = repo(t, { config: TWO_APPS })
  writeIcons(root)
  writeFileSync(path.join(root, 'lock/res/drawable/ic_stat.xml'), 'changed')
  assert.deepEqual(checkIcons(root), ['lock/res/drawable/ic_stat.xml'])
})

test('two Android apps on the default Play path fail instead of overwriting each other', (t) => {
  const root = repo(t, {
    config: {
      background: '#17181D',
      targets: { android: [{ res: 'parent/res' }, { res: 'lock/res' }] },
    },
  })
  assert.throws(
    () => planIcons(root),
    /more than one output writes store-assets\/play\/graphics\/icon\.png/,
  )
})

test('supersededIcons scans every Android app', (t) => {
  const root = repo(t, { config: TWO_APPS })
  writeIcons(root)
  put(root, 'lock/res/drawable-v24/ic_launcher_foreground.xml')
  assert.deepEqual(supersededIcons(root), [
    'lock/res/drawable-v24/ic_launcher_foreground.xml',
  ])
})

test('an entry can draw from its own masters while the exports keep the shared ones', (t) => {
  const VARIANT =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="#C0392B" d="M0 0H100V100H0Z"/></svg>'
  const config = structuredClone(TWO_APPS)
  config.targets.android[1].masters = {
    icon: 'assets/brand/lock/icon.svg',
    mono: 'assets/brand/lock/icon-mono.svg',
  }
  const root = repo(t, { config })
  mkdirSync(path.join(root, 'assets/brand/lock'))
  writeFileSync(path.join(root, 'assets/brand/lock/icon.svg'), VARIANT)
  writeFileSync(path.join(root, 'assets/brand/lock/icon-mono.svg'), VARIANT)
  writeIcons(root)

  const foreground = (res) =>
    readFileSync(
      path.join(root, res, 'drawable/ic_launcher_foreground.xml'),
      'utf8',
    )
  assert.match(foreground('lock/res'), /#C0392B/)
  assert.doesNotMatch(foreground('parent/res'), /#C0392B/)
  // The notification icon follows the variant mono master in the lock app only.
  const stat = (res) =>
    readFileSync(path.join(root, res, 'drawable/ic_stat.xml'), 'utf8')
  assert.match(stat('parent/res'), /M30 20H70V80H30Z/)
  assert.doesNotMatch(stat('lock/res'), /M30 20H70V80H30Z/)

  // The shared exports are unchanged by a variant.
  const shared = repo(t, { config: TWO_APPS })
  writeIcons(shared)
  for (const file of [
    'assets/generated/icon-512.png',
    'parent/res/drawable/ic_launcher_foreground.xml',
  ]) {
    assert.ok(
      readFileSync(path.join(root, file)).equals(
        readFileSync(path.join(shared, file)),
      ),
    )
  }
})

test('a list target, its entries and master overrides are validated by position', (t) => {
  const fails = (targets, pattern) =>
    assert.throws(
      () => planIcons(repo(t, { config: { background: '#000000', targets } })),
      pattern,
    )
  fails({ android: [] }, /targets\.android must list at least one app/)
  fails(
    { web: [{ dir: 'public' }] },
    /targets\.web must be an object; only targets\.android takes a list/,
  )
  fails(
    { android: [{ res: 'a' }, { play: false }] },
    /targets\.android\[1\]\.res must be a path/,
  )
  fails(
    { android: [{ res: 'a' }, 'b'] },
    /targets\.android\[1\] must be an object/,
  )
  fails(
    { android: [{ res: 'a', masters: { logo: 'x.svg' } }] },
    /targets\.android\[0\]\.masters\.logo is not a master; use icon, maskable, mono/,
  )
  fails(
    { android: { res: 'a', masters: { icon: 'assets/brand/none.svg' } } },
    /targets\.android\.masters\.icon \(assets\/brand\/none\.svg\) is missing/,
  )
})
