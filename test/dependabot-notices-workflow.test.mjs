import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Guards the security posture of the shared Dependabot notices workflow, which apps call with a
 * write token: dependency code never runs, and the job that can push installs and runs nothing.
 * A YAML parser is not a devkit dependency, so the jobs are cut out of the text by their keys.
 */
const workflow = readFileSync(
  new URL('../.github/workflows/dependabot-notices.yml', import.meta.url),
  'utf8',
)

/** The text of one job, from its two-space key to the next job's key or the end of the file. */
function job(name) {
  const start = workflow.indexOf(`\n  ${name}:\n`)
  assert.notEqual(start, -1, `the workflow has a ${name} job`)
  const rest = workflow.slice(start + 1)
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

/** The lines of `text` that are not YAML or shell comments. */
function codeLines(text) {
  return text.split('\n').filter((line) => !line.trim().startsWith('#'))
}

test('the workflow grants nothing by default and runs only for Dependabot pull requests from this repo', () => {
  assert.match(workflow, /\non:\n {2}workflow_call:/)
  assert.match(workflow, /\npermissions: \{\}\n/)
  assert.match(workflow, /\ndefaults:\n {2}run:\n {4}shell: bash\n/)

  const generate = job('generate')
  assert.match(generate, /github\.event_name == 'pull_request'/)
  assert.match(
    generate,
    /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/,
  )
  assert.match(
    generate,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  )
  assert.match(job('commit'), /\n {4}needs: generate\n/)
})

test('the generating job reads only and never runs an install script', () => {
  const generate = job('generate')
  assert.match(generate, /permissions:\n {6}contents: read\n {4}outputs:/)
  assert.doesNotMatch(generate, /: write/)
  assert.match(generate, /persist-credentials: false/)

  const installs = codeLines(generate).filter((line) =>
    /\bnpm (ci|install|i)\b/.test(line),
  )
  assert.ok(
    installs.length >= 2,
    'it installs the root and the standalone lockfiles',
  )
  for (const line of installs) assert.match(line, /--ignore-scripts/, line)
  assert.doesNotMatch(generate, /\bnpm (run|exec|test)\b|\bnpx\b/)
})

test('the pushing job installs nothing, runs no repo code and lets Dependabot rebase over it', () => {
  const commit = job('commit')
  assert.match(commit, /contents: write/)
  for (const line of codeLines(commit)) {
    assert.doesNotMatch(line, /\b(npm|npx|node|node_modules)\b/, line)
  }
  assert.match(commit, /\[dependabot skip\]/)
  // A dispatched rerun has the repo's secrets, so a workflow that names one is never dispatched.
  assert.ok(
    commit.includes(
      `grep -nE 'secrets\\.|secrets: inherit|: *write|write-all'`,
    ),
  )
  assert.match(commit, /git push origin "HEAD:refs\/heads\/\$HEAD_REF"/)
})
