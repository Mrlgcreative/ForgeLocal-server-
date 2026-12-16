import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

export class AbortError extends Error {
  constructor() {
    super('Commande annulée')
    this.name = 'AbortError'
  }
}

export class CommandError extends Error {
  readonly exitCode: number | null
  readonly stderrTail: string[]

  constructor(command: string, exitCode: number | null, stderrTail: string[]) {
    const detail = stderrTail.at(-1)
    super(detail ? `${command} a échoué : ${detail}` : `${command} a échoué (code ${exitCode ?? 'inconnu'})`)
    this.name = 'CommandError'
    this.exitCode = exitCode
    this.stderrTail = stderrTail
  }
}

export function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Not in this directory.
    }
  }
  return null
}

export interface SpawnOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
  onStart?: (pid: number) => void
}

export interface SpawnResult {
  code: number | null
}

export function spawnCommand(command: string, args: string[], options: SpawnOptions): Promise<SpawnResult> {
  if (options.signal?.aborted) return Promise.reject(new AbortError())

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stderrTail: string[] = []
    let settled = false
    let abortRequested = false
    let killTimer: NodeJS.Timeout | undefined

    const killGroup = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, signal)
      } catch {
        try {
          child.kill(signal)
        } catch {
          // Process already gone.
        }
      }
    }

    const onAbort = (): void => {
      if (settled) return
      abortRequested = true
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), 10_000)
      killTimer.unref()
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      options.signal?.removeEventListener('abort', onAbort)
      if (killTimer) clearTimeout(killTimer)
      settled = true
    }

    const pending: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' }

    const emitLine = (stream: 'stdout' | 'stderr', line: string): void => {
      if (line.length === 0) return
      if (stream === 'stderr') {
        stderrTail.push(line)
        if (stderrTail.length > 8) stderrTail.shift()
      }
      options.onLine?.(line, stream)
    }

    const wireLines = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      const parts = (pending[stream] + chunk.toString()).split(/\r?\n/)
      pending[stream] = parts.pop() ?? ''
      for (const line of parts) emitLine(stream, line)
    }

    child.stdout?.on('data', (chunk: Buffer) => wireLines('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => wireLines('stderr', chunk))

    child.once('spawn', () => {
      if (child.pid) options.onStart?.(child.pid)
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      cleanup()
      const message =
        error.code === 'ENOENT' ? `Commande introuvable : ${command}` : `Impossible de lancer ${command} : ${error.message}`
      reject(new Error(message))
    })

    child.once('close', (code) => {
      if (settled) return
      cleanup()
      for (const stream of ['stdout', 'stderr'] as const) {
        const line = pending[stream].trim()
        if (line) emitLine(stream, line)
      }
      if (abortRequested) {
        reject(new AbortError())
      } else if (code === 0) {
        resolve({ code })
      } else {
        reject(new CommandError(command, code, stderrTail))
      }
    })
  })
}

export async function captureCommand(command: string, args: string[], options: SpawnOptions): Promise<string> {
  let output = ''
  await spawnCommand(command, args, {
    ...options,
    onLine: (line, stream) => {
      output += `${line}\n`
      options.onLine?.(line, stream)
    },
  })
  return output
}
