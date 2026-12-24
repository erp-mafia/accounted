import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * scripts/ci/pull-image.sh stands between a registry that refuses shared
 * runners and every database job. Its second and third source run only on the
 * day the first one says no, so they are tried here with a stand-in docker.
 */
const SCRIPT = resolve('scripts/ci/pull-image.sh')
const DIGEST = `sha256:${'a'.repeat(64)}`

describe.skipIf(process.platform === 'win32')('pull-image.sh', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pull-image-'))
    // Says no to every reference that $REFUSES matches, and to all of them the
    // first $REFUSALS times; writes down what it was asked for.
    writeFileSync(
      join(dir, 'docker'),
      [
        '#!/usr/bin/env bash',
        'echo "$*" >> "$ASKED"',
        'if [[ $(wc -l < "$ASKED") -le ${REFUSALS:-0} || "$*" =~ ${REFUSES:-^$} ]]; then',
        '  echo "docker: Error response from daemon: error from registry: Data limit exceeded" >&2',
        '  exit 1',
        'fi',
        'echo "${@: -1}"',
      ].join('\n'),
    )
    chmodSync(join(dir, 'docker'), 0o755)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function pull(env: Record<string, string>, ...args: string[]) {
    const asked = join(dir, 'asked')
    writeFileSync(asked, '')
    const run = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ASKED: asked, PULL_IMAGE_PAUSE: '0', ...env },
    })
    const lines = readFileSync(asked, 'utf8').trim().split('\n').filter(Boolean)
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, asked: lines.map((l) => l.split(' ').at(-1)) }
  }

  it('prints the first registry and asks no other when it hands the image out', () => {
    const run = pull({}, DIGEST, 'one.test/pg', 'two.test/pg')
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(`one.test/pg@${DIGEST}\n`)
    expect(run.asked).toEqual([`one.test/pg@${DIGEST}`])
  })

  it('goes to the next registry, with the same digest, when one refuses', () => {
    const run = pull({ REFUSES: 'one.test' }, DIGEST, 'one.test/pg', 'two.test/pg')
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(`two.test/pg@${DIGEST}\n`)
    expect(run.stderr).toContain('Data limit exceeded')
  })

  it('asks them all again when every one refused', () => {
    const run = pull({ REFUSALS: '2' }, DIGEST, 'one.test/pg', 'two.test/pg')
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(`one.test/pg@${DIGEST}\n`)
    expect(run.asked).toHaveLength(3)
  })

  it('fails, and prints no reference, when no registry gives in', () => {
    const run = pull({ REFUSES: 'test/pg' }, DIGEST, 'one.test/pg', 'two.test/pg')
    expect(run.status).toBe(1)
    expect(run.stdout).toBe('')
    expect(run.asked).toHaveLength(6)
    expect(run.stderr).toContain(`no registry handed out ${DIGEST}`)
  })
})
