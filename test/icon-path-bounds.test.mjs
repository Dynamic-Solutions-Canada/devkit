import assert from 'node:assert/strict'
import test from 'node:test'

import { Resvg } from '@resvg/resvg-js'

import { parsePathData, pathsBounds } from '../src/icons/path-bounds.mjs'

/** The box around one path's art. */
function bounds(d) {
  return pathsBounds([{ d }], 'test.svg')
}

/**
 * The box around the pixels a path fills, in path units, found by drawing it large on a
 * 100-unit canvas: an independent measure of where the art really is.
 */
function drawnBounds(d) {
  const pixelsPerUnit = 10
  const size = 100 * pixelsPerUnit
  const image = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="#000" d="${d}"/></svg>`,
    { fitTo: { mode: 'width', value: size } },
  ).render()
  // Read once: the renderer copies the whole image on every access.
  const pixels = image.pixels

  let minX = size
  let minY = size
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (pixels[(y * size + x) * 4 + 3] === 0) continue
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  return {
    x: minX / pixelsPerUnit,
    y: minY / pixelsPerUnit,
    width: (maxX + 1 - minX) / pixelsPerUnit,
    height: (maxY + 1 - minY) / pixelsPerUnit,
  }
}

/** Asserts the computed box matches the drawn one to within a pixel of the drawing on each edge. */
function assertMatchesDrawing(d) {
  const computed = bounds(d)
  const drawn = drawnBounds(d)
  const tolerance = 0.11
  const edges = (box) => [box.x, box.y, box.x + box.width, box.y + box.height]
  edges(computed).forEach((edge, index) => {
    assert.ok(
      Math.abs(edge - edges(drawn)[index]) <= tolerance,
      `${d}: computed ${JSON.stringify(computed)}, drawn ${JSON.stringify(drawn)}`,
    )
  })
}

test('straight commands are bounded, absolute and relative', () => {
  assert.deepEqual(bounds('M30 20H70V80H30Z'), {
    x: 30,
    y: 20,
    width: 40,
    height: 60,
  })
  assert.deepEqual(bounds('m30 20h40v60h-40z'), {
    x: 30,
    y: 20,
    width: 40,
    height: 60,
  })
  // Pairs after a moveto are linetos, and numbers may run together.
  assert.deepEqual(bounds('M10-5 20,5 .5.5 1e1 2E1'), {
    x: 0.5,
    y: -5,
    width: 19.5,
    height: 25,
  })
})

test('a moveto that draws nothing is left out of the box', () => {
  assert.deepEqual(bounds('M0 0 M10 10 L20 30'), {
    x: 10,
    y: 10,
    width: 10,
    height: 20,
  })
})

test('a relative command after Z starts from the start of the closed subpath', () => {
  assert.deepEqual(bounds('M10 10 L20 10 L20 20 Z l-5 0'), {
    x: 5,
    y: 10,
    width: 15,
    height: 10,
  })
})

test('curves are bounded by where they turn, not by their control points', () => {
  // The control point is at y = -10, but the curve only reaches y = 0.
  assert.deepEqual(bounds('M10 10 Q32 -10 54 10 L54 20 L10 20 Z'), {
    x: 10,
    y: 0,
    width: 44,
    height: 20,
  })
  // Controls at y = 0 pull a cubic three quarters of the way there.
  assert.deepEqual(bounds('M10 40 C10 0 50 0 50 40 Z'), {
    x: 10,
    y: 10,
    width: 40,
    height: 30,
  })
  // A symmetric cubic whose decimals leave the leading coefficient a rounding error off zero.
  assert.deepEqual(bounds('M0.1 0.1 C0.1 0.7 0.9 0.7 0.9 0.1 Z'), {
    x: 0.1,
    y: 0.1,
    width: 0.8,
    height: 0.45,
  })
  // A cubic that is a straight line in x still has its y turn found.
  assert.deepEqual(bounds('M0 0 C10 30 20 30 30 0'), {
    x: 0,
    y: 0,
    width: 30,
    height: 22.5,
  })
})

test('S and T mirror the last control point only after a curve of their own kind', () => {
  assert.deepEqual(
    bounds('M10 50 Q30 10 50 50 T90 50'),
    bounds('M10 50 Q30 10 50 50 Q70 90 90 50'),
  )
  assert.deepEqual(
    bounds('M10 50 C20 10 40 10 50 50 S80 90 90 50'),
    bounds('M10 50 C20 10 40 10 50 50 C60 90 80 90 90 50'),
  )
  // With no curve before it, T is a straight line and S starts with its control on the point.
  assert.deepEqual(bounds('M10 50 T90 50 L90 60'), {
    x: 10,
    y: 50,
    width: 80,
    height: 10,
  })
  assert.deepEqual(
    bounds('M10 50 S80 90 90 50'),
    bounds('M10 50 C10 50 80 90 90 50'),
  )
})

test('arcs are bounded by the part of the ellipse they cover', () => {
  // Two half circles make a full one of radius 20 around 50,50; the flags run together.
  assert.deepEqual(bounds('M30 50 A20 20 0 0170 50 A20 20 0 0130 50Z'), {
    x: 30,
    y: 30,
    width: 40,
    height: 40,
  })
  // The short way round a quarter circle never reaches the far side.
  assert.deepEqual(bounds('M50 30 A20 20 0 0 1 70 50 L50 50 Z'), {
    x: 50,
    y: 30,
    width: 20,
    height: 20,
  })
  // The long way round covers three quarters of it.
  assert.deepEqual(bounds('M50 30 A20 20 0 1 0 70 50 L50 50 Z'), {
    x: 30,
    y: 30,
    width: 40,
    height: 40,
  })
  // Radii too small to reach are scaled up: this becomes a half circle of radius 20.
  assert.deepEqual(bounds('M30 50 A1 1 0 0 1 70 50 Z'), {
    x: 30,
    y: 30,
    width: 40,
    height: 20,
  })
  // A zero radius is a straight line.
  assert.deepEqual(bounds('M30 50 A0 20 0 0 1 70 60'), {
    x: 30,
    y: 50,
    width: 40,
    height: 10,
  })
})

test('the computed box matches where the renderer draws the art', () => {
  for (const d of [
    'M10 10 Q32 -10 54 10 L54 20 L10 20 Z',
    'M30 20 C5 30 -5 60 20 70 L60 75 L80 40 C75 10 50 5 30 20 Z',
    'M10 10 C10 70 90 70 90 10 Z',
    'M10 50 c10 -40 30 -40 40 0 s30 40 40 0 v30 h-80 z',
    'M10 50 q20 -40 40 0 t40 0 v20 h-80 z',
    'M20 60 A30 15 30 1 1 70 40 L60 80 Z',
    'M20 60 a30 15 -40 0 0 50 -20 v40 z',
    'M70 30 A25 40 75 1 0 40 80 Z',
  ]) {
    assertMatchesDrawing(d)
  }
})

test('path data that cannot be read is refused, naming the master', () => {
  assert.throws(
    () => bounds('M0 0 X10 10'),
    /test\.svg uses the unknown path command "X"/,
  )
  assert.throws(
    () => bounds('L10 10'),
    /test\.svg has a path that does not start with M/,
  )
  assert.throws(
    () => bounds('M0 0 L10'),
    /"L" path command with too few numbers/,
  )
  assert.throws(() => bounds('M0 0 L'), /"L" path command with no numbers/)
  assert.throws(() => bounds('M0 0 L10 10 #'), /unreadable path data at "#"/)
  assert.throws(
    () => bounds('M0 0 A5 5 0 2 1 10 10'),
    /"A" path command with too few numbers/,
  )
})

test('paths that draw nothing, or a single point, are refused', () => {
  assert.throws(() => bounds('M5 5'), /test\.svg has no art to fit/)
  assert.throws(() => bounds('M5 5 Z'), /test\.svg has no art to fit/)
})

test('the box covers every path given', () => {
  assert.deepEqual(
    pathsBounds([{ d: 'M10 10H20V20Z' }, { d: 'M60 70H90V75Z' }], 'test.svg'),
    { x: 10, y: 10, width: 80, height: 65 },
  )
})

test('parsePathData keeps the case of each command and splits repeats', () => {
  assert.deepEqual(parsePathData('m1 2 3 4L5 6 7 8z', 'test.svg'), [
    { command: 'm', args: [1, 2] },
    { command: 'l', args: [3, 4] },
    { command: 'L', args: [5, 6] },
    { command: 'L', args: [7, 8] },
    { command: 'z', args: [] },
  ])
})
