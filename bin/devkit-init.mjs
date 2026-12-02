#!/usr/bin/env node
/**
 * `devkit-init [--check | --replace <path>...]`: writes or checks the dev glue devkit generates into
 * an app.
 *
 * Without options it writes the runner, the lifecycle npm scripts and, if missing, a first
 * `compose.dev.yml`, and lists what changed. Run it after adding devkit and after every pin bump,
 * then commit the result. `--check` writes nothing and fails when an owned output is out of date,
 * for the app's `validate` gate.
 *
 * It never replaces a file or npm script devkit did not generate: it writes nothing, names them and
 * exits 1. `--replace <path>` (repeatable) gives consent for one file, `package.json` for scripts.
 *
 * Like `devkit-test`, it needs no bootstrapped machine and no nvm runtime switch, so the check runs
 * the same in CI. It reads only `package.json` and `devkit.config.mjs`.
 */
import {
  checkTemplates,
  describeForeign,
  findForeign,
  templateWarnings,
  writeTemplates,
} from '../src/app-templates.mjs'
import { loadProjectConfig } from '../src/project-config.mjs'

const root = process.cwd()

/** Reads `--check` or repeatable `--replace <path>`; anything else is refused. */
function parseArguments(argv) {
  const options = { check: false, replace: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--check') {
      options.check = true
      continue
    }
    if (argument !== '--replace') {
      throw new Error(`devkit-init: unknown argument ${argument}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error('devkit-init: --replace needs a path')
    }
    options.replace.push(value)
    index += 1
  }

  if (options.check && options.replace.length > 0) {
    throw new Error('devkit-init: --check writes nothing, so drop --replace')
  }
  return options
}

try {
  const { check, replace } = parseArguments(process.argv.slice(2))
  const { generated } = await loadProjectConfig(root)

  if (check) {
    const stale = checkTemplates({ root, generated })
    if (stale.length > 0) {
      console.error('devkit-init: these generated files are out of date:')
      for (const file of stale) console.error(`  ${file}`)
      const foreign = findForeign({ root, generated })
      if (foreign.length > 0) console.error(describeForeign(foreign))
      else console.error('Run `devkit-init` and commit the result.')
      process.exitCode = 1
    } else {
      console.log('devkit-init: generated files are up to date')
    }
  } else {
    const written = writeTemplates({ root, generated, replace })
    if (written.length === 0) console.log('devkit-init: nothing to change')
    for (const file of written) console.log(`  + ${file}`)
    for (const warning of templateWarnings({ root, generated })) {
      console.warn(`devkit-init: ${warning}`)
    }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
