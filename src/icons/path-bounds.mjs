/**
 * The bounding box of SVG path data, for fitting a master's art (not its viewBox) into an icon.
 *
 * It reads every path command (M, L, H, V, C, S, Q, T, A and Z, absolute and relative) and bounds
 * curves and arcs by their true extrema, never by their control points, so a box is exactly as
 * large as the filled shape. The maths is done here instead of asking the renderer, because the
 * pinned renderer's own box is not tight around quadratic curves, and using it would tie the
 * generated text to the renderer's version.
 */

/** How many numbers each command takes per repeat, keyed by its upper-case letter. */
const ARGUMENT_COUNTS = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  A: 7,
  Z: 0,
}

/** The two arc arguments that are single `0` or `1` flags and may be written with no separator. */
const ARC_FLAG_POSITIONS = [3, 4]

/** Boxes are rounded to this many decimals, so last-bit trigonometry differences never show. */
const BOX_DECIMALS = 4

const SEPARATORS = /[\s,]*/y
const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y
const FLAG = /[01]/y

/**
 * Splits path data into segments, one per repeat of a command.
 *
 * @param {string} d the path's `d` attribute
 * @param {string} name the master's name, for errors
 * @returns {{ command: string, args: number[] }[]} `command` keeps its case (lower is relative);
 *   extra coordinate pairs after a moveto come back as the lineto they mean
 * @throws on a command letter SVG does not define, a missing number, or data not starting with a moveto
 */
export function parsePathData(d, name) {
  const segments = []
  let position = 0

  /** Reads one token matching `pattern` at the current position, or returns undefined. */
  const take = (pattern) => {
    SEPARATORS.lastIndex = position
    SEPARATORS.exec(d)
    pattern.lastIndex = SEPARATORS.lastIndex
    const match = pattern.exec(d)
    if (!match) return undefined
    position = pattern.lastIndex
    return match[0]
  }

  /** Reads the numbers of one repeat of `command`, or undefined when no number starts here. */
  const takeArguments = (command, count) => {
    const args = []
    for (let index = 0; index < count; index += 1) {
      const isFlag =
        command.toUpperCase() === 'A' && ARC_FLAG_POSITIONS.includes(index)
      const token = take(isFlag ? FLAG : NUMBER)
      if (token === undefined) {
        if (index === 0) return undefined
        throw new Error(
          `devkit-icons: ${name} has a "${command}" path command with too few numbers`,
        )
      }
      args.push(Number(token))
    }
    return args
  }

  for (;;) {
    const letter = take(/[A-Za-z]/y)
    if (letter === undefined) break

    const count = ARGUMENT_COUNTS[letter.toUpperCase()]
    if (count === undefined) {
      throw new Error(
        `devkit-icons: ${name} uses the unknown path command "${letter}"`,
      )
    }
    if (segments.length === 0 && letter.toUpperCase() !== 'M') {
      throw new Error(
        `devkit-icons: ${name} has a path that does not start with M`,
      )
    }
    if (count === 0) {
      segments.push({ command: letter, args: [] })
      continue
    }

    // A command's numbers may repeat; pairs after a moveto are linetos of the same case.
    let command = letter
    let args = takeArguments(command, count)
    if (args === undefined) {
      throw new Error(
        `devkit-icons: ${name} has a "${letter}" path command with no numbers`,
      )
    }
    while (args !== undefined) {
      segments.push({ command, args })
      if (command === 'M') command = 'L'
      if (command === 'm') command = 'l'
      args = takeArguments(command, count)
    }
  }

  SEPARATORS.lastIndex = position
  SEPARATORS.exec(d)
  if (SEPARATORS.lastIndex !== d.length) {
    throw new Error(
      `devkit-icons: ${name} has unreadable path data at "${d.slice(SEPARATORS.lastIndex, SEPARATORS.lastIndex + 20)}"`,
    )
  }
  return segments
}

/** An empty box that grows as points are added. */
function emptyBox() {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
}

/** Grows `box` to hold the point `x, y`. */
function addPoint(box, x, y) {
  box.minX = Math.min(box.minX, x)
  box.minY = Math.min(box.minY, y)
  box.maxX = Math.max(box.maxX, x)
  box.maxY = Math.max(box.maxY, y)
}

/** A quadratic Bezier's value at `t` on one axis. */
function quadraticAt(p0, p1, p2, t) {
  const u = 1 - t
  return u * u * p0 + 2 * u * t * p1 + t * t * p2
}

/** A cubic Bezier's value at `t` on one axis. */
function cubicAt(p0, p1, p2, p3, t) {
  const u = 1 - t
  return (
    u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
  )
}

/** Where, strictly inside 0..1, a quadratic Bezier turns around on one axis. */
function quadraticTurns(p0, p1, p2) {
  const denominator = p0 - 2 * p1 + p2
  if (denominator === 0) return []
  const t = (p0 - p1) / denominator
  return t > 0 && t < 1 ? [t] : []
}

/** Where, strictly inside 0..1, a cubic Bezier turns around on one axis. */
function cubicTurns(p0, p1, p2, p3) {
  // A third of the derivative is a*t^2 + 2*b*t + c.
  const a = -p0 + 3 * p1 - 3 * p2 + p3
  const b = p0 - 2 * p1 + p2
  const c = p1 - p0

  const discriminant = b * b - a * c
  if (discriminant < 0) return []

  // The form of the quadratic formula that never subtracts two nearly equal numbers. It matters
  // when `a` should be zero (a symmetric curve) but rounding leaves it a hair off: dividing by
  // that hair would throw the real turn away. A root that does not exist comes out not finite.
  const direction = b < 0 ? -1 : 1
  const q = -(b + direction * Math.sqrt(discriminant))
  const roots = [q / a, c / q]
  return roots.filter((t) => Number.isFinite(t) && t > 0 && t < 1)
}

/** Grows `box` to hold the quadratic Bezier from `p0` through control `p1` to `p2` (each `[x, y]`). */
function addQuadratic(box, p0, p1, p2) {
  addPoint(box, p0[0], p0[1])
  addPoint(box, p2[0], p2[1])
  for (const t of quadraticTurns(p0[0], p1[0], p2[0])) {
    addPoint(box, quadraticAt(p0[0], p1[0], p2[0], t), p0[1])
  }
  for (const t of quadraticTurns(p0[1], p1[1], p2[1])) {
    addPoint(box, p0[0], quadraticAt(p0[1], p1[1], p2[1], t))
  }
}

/** Grows `box` to hold the cubic Bezier from `p0` to `p3` with controls `p1` and `p2` (each `[x, y]`). */
function addCubic(box, p0, p1, p2, p3) {
  addPoint(box, p0[0], p0[1])
  addPoint(box, p3[0], p3[1])
  for (const t of cubicTurns(p0[0], p1[0], p2[0], p3[0])) {
    addPoint(box, cubicAt(p0[0], p1[0], p2[0], p3[0], t), p0[1])
  }
  for (const t of cubicTurns(p0[1], p1[1], p2[1], p3[1])) {
    addPoint(box, p0[0], cubicAt(p0[1], p1[1], p2[1], p3[1], t))
  }
}

/**
 * Grows `box` to hold an elliptical arc given the way path data gives it: from `from` to `to`
 * (each `[x, y]`), with radii, the ellipse's rotation in degrees and the two flags. Follows the
 * SVG rules for odd input: a zero radius is a straight line, and radii too small to reach are
 * scaled up until they do.
 */
function addArc(box, from, to, { rx, ry, rotation, largeArc, sweep }) {
  addPoint(box, from[0], from[1])
  addPoint(box, to[0], to[1])

  let radiusX = Math.abs(rx)
  let radiusY = Math.abs(ry)
  const samePoint = from[0] === to[0] && from[1] === to[1]
  if (samePoint || radiusX === 0 || radiusY === 0) return

  // Step 1 of the SVG conversion: the endpoints in the ellipse's own, unrotated frame.
  const phi = (rotation * Math.PI) / 180
  const cosPhi = Math.cos(phi)
  const sinPhi = Math.sin(phi)
  const halfX = (from[0] - to[0]) / 2
  const halfY = (from[1] - to[1]) / 2
  const x1 = cosPhi * halfX + sinPhi * halfY
  const y1 = -sinPhi * halfX + cosPhi * halfY

  // Radii that cannot span the endpoints grow until they just do.
  const reach =
    (x1 * x1) / (radiusX * radiusX) + (y1 * y1) / (radiusY * radiusY)
  if (reach > 1) {
    radiusX *= Math.sqrt(reach)
    radiusY *= Math.sqrt(reach)
  }

  // Step 2: the centre, first in that frame and then in the path's.
  const numerator =
    radiusX * radiusX * radiusY * radiusY -
    radiusX * radiusX * y1 * y1 -
    radiusY * radiusY * x1 * x1
  const denominator = radiusX * radiusX * y1 * y1 + radiusY * radiusY * x1 * x1
  const side = largeArc === sweep ? -1 : 1
  const factor = side * Math.sqrt(Math.max(0, numerator / denominator))
  const centreX1 = (factor * radiusX * y1) / radiusY
  const centreY1 = (-factor * radiusY * x1) / radiusX
  const centreX = cosPhi * centreX1 - sinPhi * centreY1 + (from[0] + to[0]) / 2
  const centreY = sinPhi * centreX1 + cosPhi * centreY1 + (from[1] + to[1]) / 2

  // Step 3: the start angle and the signed angle travelled.
  const startAngle = Math.atan2(
    (y1 - centreY1) / radiusY,
    (x1 - centreX1) / radiusX,
  )
  const endAngle = Math.atan2(
    (-y1 - centreY1) / radiusY,
    (-x1 - centreX1) / radiusX,
  )
  const fullTurn = 2 * Math.PI
  let travelled = endAngle - startAngle
  if (sweep && travelled < 0) travelled += fullTurn
  if (!sweep && travelled > 0) travelled -= fullTurn

  // The ellipse's leftmost, rightmost, top and bottom points count only when the arc passes them.
  const turnX = Math.atan2(-radiusY * sinPhi, radiusX * cosPhi)
  const turnY = Math.atan2(radiusY * cosPhi, radiusX * sinPhi)
  for (const angle of [turnX, turnX + Math.PI, turnY, turnY + Math.PI]) {
    const direction = travelled < 0 ? -1 : 1
    const along =
      ((((angle - startAngle) * direction) % fullTurn) + fullTurn) % fullTurn
    if (along > Math.abs(travelled)) continue

    const cosAngle = Math.cos(angle)
    const sinAngle = Math.sin(angle)
    addPoint(
      box,
      centreX + radiusX * cosAngle * cosPhi - radiusY * sinAngle * sinPhi,
      centreY + radiusX * cosAngle * sinPhi + radiusY * sinAngle * cosPhi,
    )
  }
}

/**
 * Grows `box` to hold everything one path draws.
 *
 * @param {object} box the box to grow, from `emptyBox`
 * @param {string} d the path's `d` attribute
 * @param {string} name the master's name, for errors
 */
function addPath(box, d, name) {
  let current = [0, 0]
  let subpathStart = [0, 0]
  // The last control point, kept only while the next S or T may mirror it.
  let lastCubicControl
  let lastQuadraticControl

  for (const { command, args } of parsePathData(d, name)) {
    const relative = command !== command.toUpperCase()
    const type = command.toUpperCase()
    /** The point at `args[index]`, made absolute. */
    const point = (index) =>
      relative
        ? [current[0] + args[index], current[1] + args[index + 1]]
        : [args[index], args[index + 1]]
    /** The current point mirrored through itself from `control`, or itself with nothing to mirror. */
    const mirrored = (control) =>
      control
        ? [2 * current[0] - control[0], 2 * current[1] - control[1]]
        : current

    let end = current
    let cubicControl
    let quadraticControl

    if (type === 'M') {
      // A moveto alone draws nothing, so it joins the box only once something is drawn from it.
      end = point(0)
      subpathStart = end
    } else if (type === 'Z') {
      end = subpathStart
    } else if (type === 'L') {
      end = point(0)
    } else if (type === 'H') {
      end = [relative ? current[0] + args[0] : args[0], current[1]]
    } else if (type === 'V') {
      end = [current[0], relative ? current[1] + args[0] : args[0]]
    } else if (type === 'C') {
      cubicControl = point(2)
      end = point(4)
      addCubic(box, current, point(0), cubicControl, end)
    } else if (type === 'S') {
      cubicControl = point(0)
      end = point(2)
      addCubic(box, current, mirrored(lastCubicControl), cubicControl, end)
    } else if (type === 'Q') {
      quadraticControl = point(0)
      end = point(2)
      addQuadratic(box, current, quadraticControl, end)
    } else if (type === 'T') {
      quadraticControl = mirrored(lastQuadraticControl)
      end = point(0)
      addQuadratic(box, current, quadraticControl, end)
    } else if (type === 'A') {
      end = point(5)
      addArc(box, current, end, {
        rx: args[0],
        ry: args[1],
        rotation: args[2],
        largeArc: args[3] === 1,
        sweep: args[4] === 1,
      })
    }

    if (type !== 'M') {
      addPoint(box, current[0], current[1])
      addPoint(box, end[0], end[1])
    }
    current = end
    lastCubicControl = cubicControl
    lastQuadraticControl = quadraticControl
  }
}

/**
 * The box around everything a set of filled paths draws, in the paths' own units.
 *
 * @param {{ d: string }[]} paths the paths, as `flatPaths` returns them
 * @param {string} name the master's name, for errors
 * @returns {{ x: number, y: number, width: number, height: number }} rounded to four decimals
 * @throws when the paths draw nothing, or only a single point
 */
export function pathsBounds(paths, name) {
  const box = emptyBox()
  for (const { d } of paths) addPath(box, d, name)

  const round = (value) => Number(value.toFixed(BOX_DECIMALS))
  const x = round(box.minX)
  const y = round(box.minY)
  const width = round(box.maxX) - x
  const height = round(box.maxY) - y
  if (!(Math.max(width, height) > 0)) {
    throw new Error(`devkit-icons: ${name} has no art to fit`)
  }
  return { x, y, width: round(width), height: round(height) }
}
