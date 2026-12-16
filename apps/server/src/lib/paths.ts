import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

export function resolveLocalSource(path: string): string {
  return isAbsolute(path) ? path : resolve(expandHome(path))
}
