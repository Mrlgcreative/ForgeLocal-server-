import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BuildLog, classifyLine, readLogLines } from './logs.js'

const dirs: string[] = []

function tempLog(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forgelocal-log-'))
  dirs.push(dir)
  return join(dir, 'build.log')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('classifyLine', () => {
  it('marks build failures and errors', () => {
    expect(classifyLine('BUILD FAILED in 12s')).toBe('error')
    expect(classifyLine('FAILURE: Build failed with an exception.')).toBe('error')
    expect(classifyLine('error: cannot find symbol')).toBe('error')
    expect(classifyLine('java.lang.Exception: nope')).toBe('error')
    expect(classifyLine('fatal: repository not found')).toBe('error')
  })

  it('marks warnings', () => {
    expect(classifyLine('warning: unused variable')).toBe('warn')
    expect(classifyLine('Deprecated Gradle features were used')).toBe('warn')
    expect(classifyLine('  warn Something odd')).toBe('warn')
  })

  it('marks successes and keeps the rest as info', () => {
    expect(classifyLine('BUILD SUCCESSFUL in 42s')).toBe('ok')
    expect(classifyLine('Successfully installed dependencies')).toBe('ok')
    expect(classifyLine('> Task :app:assembleRelease')).toBe('info')
  })
})

describe('BuildLog phases', () => {
  it('stamps lines with the phase of their EAS tag until the next tag', () => {
    const file = tempLog()
    const log = new BuildLog(file, () => {})
    log.phase = 'waiting'
    log.info('[START_BUILD] Starting build')
    log.info('[RUN_GRADLEW] > Task :app:assembleRelease')
    log.info('untagged gradle output')
    log.info('[UNKNOWN_TAG] should keep the current phase')
    log.close()

    const lines = readLogLines(file)
    expect(lines.map((line) => line.phase)).toEqual([
      'spin-up',
      'run-gradlew',
      'run-gradlew',
      'run-gradlew',
    ])
  })
})
