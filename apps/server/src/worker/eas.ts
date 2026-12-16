import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EasProfile, Project } from '@forgelocal/shared'
import { resolveLocalSource } from '../lib/paths.js'
import { cloneRepository } from './git.js'

export function parseEasProfiles(raw: unknown): EasProfile[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('eas.json doit contenir un objet JSON.')
  }
  const build = (raw as { build?: unknown }).build
  if (build === undefined) return []
  if (!build || typeof build !== 'object' || Array.isArray(build)) {
    throw new Error('La propriété « build » de eas.json est invalide.')
  }

  return Object.entries(build).map(([name, value]) => {
    const config = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    const android =
      config.android && typeof config.android === 'object'
        ? (config.android as Record<string, unknown>)
        : {}
    const buildType = typeof android.buildType === 'string' ? android.buildType : null
    const developmentClient = config.developmentClient === true
    return {
      name,
      format: buildType === 'apk' ? 'apk' : buildType === 'app-bundle' ? 'aab' : developmentClient ? 'apk' : 'aab',
      distribution: typeof config.distribution === 'string' ? config.distribution : null,
      developmentClient,
    }
  })
}

function readProfilesFromFile(file: string): EasProfile[] {
  if (!existsSync(file)) {
    throw new Error(`Aucun fichier eas.json trouvé (${file}).`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`eas.json invalide : ${(error as Error).message}`)
  }
  return parseEasProfiles(raw)
}

export async function readEasProfilesForProject(project: Project, branch?: string | null): Promise<EasProfile[]> {
  if (project.sourceType === 'local') {
    return readProfilesFromFile(join(resolveLocalSource(project.source), 'eas.json'))
  }

  const temp = mkdtempSync(join(tmpdir(), 'forgelocal-eas-'))
  try {
    await cloneRepository(project.source, branch || project.defaultBranch, join(temp, 'repo'))
    return readProfilesFromFile(join(temp, 'repo', 'eas.json'))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
