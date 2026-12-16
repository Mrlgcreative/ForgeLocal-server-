import { lookup } from 'node:dns/promises'
import { dirname } from 'node:path'
import type { Project } from '@forgelocal/shared'
import { AbortError, captureCommand, spawnCommand } from '../lib/exec.js'
import { resolveLocalSource } from '../lib/paths.js'

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' }

export function isSafeBranch(branch: string): boolean {
  return (
    /^[A-Za-z0-9._/-]+$/.test(branch) &&
    !branch.startsWith('-') &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.lock')
  )
}

export interface CloneOptions {
  signal?: AbortSignal
  onLine?: (line: string) => void
}

/** Hostname of a Git remote: https/ssh/git URL or scp-like git@host:path. */
export function gitHost(source: string): string | null {
  if (!source.includes('://')) {
    const scp = source.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)/)
    if (scp?.[1]) return scp[1]
  }
  try {
    return new URL(source).hostname || null
  } catch {
    return null
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError())
    let timer: NodeJS.Timeout
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new AbortError())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface RemoteCheckOptions {
  signal?: AbortSignal
  attempts?: number
  retryDelayMs?: number
  /** Test seam: replaces dns.lookup. */
  lookup?: (host: string) => Promise<unknown>
}

/**
 * Checks that the Git host resolves before spending time on a clone.
 * Transient DNS failures are retried; a persistent one becomes a readable error.
 */
export async function checkRemoteHost(
  source: string,
  options: RemoteCheckOptions = {},
): Promise<void> {
  const host = gitHost(source)
  if (!host) return
  const resolveHost = options.lookup ?? ((name: string) => lookup(name))
  const attempts = Math.max(1, options.attempts ?? 3)
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await resolveHost(host)
      return
    } catch (error) {
      if (options.signal?.aborted) throw new AbortError()
      if (attempt === attempts) {
        throw new Error(
          `Impossible de joindre ${host} : vérifiez la connexion internet, le DNS ou le VPN, puis relancez le build.`,
          { cause: error },
        )
      }
      await delay((options.retryDelayMs ?? 1000) * attempt, options.signal)
    }
  }
}

export async function cloneRepository(
  source: string,
  branch: string,
  destination: string,
  options: CloneOptions = {},
): Promise<string> {
  if (!isSafeBranch(branch)) throw new Error(`Nom de branche invalide : ${branch}`)
  await checkRemoteHost(source, { signal: options.signal })
  await spawnCommand(
    'git',
    ['clone', '--depth', '1', '--single-branch', '--branch', branch, source, destination],
    {
      cwd: dirname(destination),
      env: GIT_ENV,
      signal: options.signal,
      onLine: (line) => options.onLine?.(line),
    },
  )
  const sha = (
    await captureCommand('git', ['-C', destination, 'rev-parse', 'HEAD'], {
      cwd: dirname(destination),
      env: GIT_ENV,
    })
  )
    .trim()
    .split('\n')[0]
  return sha ?? ''
}

export async function listBranches(project: Project): Promise<string[]> {
  if (project.sourceType === 'local') {
    const source = resolveLocalSource(project.source)
    try {
      const output = await captureCommand(
        'git',
        ['-C', source, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'],
        { cwd: source, env: GIT_ENV },
      )
      const branches = new Set<string>()
      for (const raw of output.split('\n')) {
        const name = raw.trim().replace(/^origin\//, '')
        if (!name || name === 'HEAD' || name.endsWith('/HEAD')) continue
        branches.add(name)
      }
      if (branches.size === 0) branches.add(project.defaultBranch)
      return [...branches]
    } catch {
      // A local Expo project does not have to be a Git repository.
      return [project.defaultBranch]
    }
  }

  try {
    const output = await captureCommand('git', ['ls-remote', '--heads', project.source], {
      cwd: process.cwd(),
      env: GIT_ENV,
    })
    const branches = new Set<string>()
    for (const raw of output.split('\n')) {
      const match = raw.match(/\trefs\/heads\/(.+)$/)
      if (match?.[1]) branches.add(match[1])
    }
    return [...branches]
  } catch (error) {
    throw new Error(`Impossible de lire les branches du dépôt Git : ${(error as Error).message}`)
  }
}
