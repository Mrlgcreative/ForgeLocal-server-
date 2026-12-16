import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AuthUser, BranchesResponse, EasProfile, Project, ProjectWithLastBuild } from '@forgelocal/shared'
import type { Db } from '../db/index.js'
import {
  getLastBuildForProject,
  getProject,
  toProject,
} from '../db/index.js'
import { ForgeError, type ForgeClient } from '../forge/client.js'
import { fail } from '../lib/http.js'
import { resolveLocalSource } from '../lib/paths.js'
import { readSession } from '../lib/session.js'
import { readEasProfilesForProject } from '../worker/eas.js'
import { isSafeBranch, listBranches } from '../worker/git.js'

const NAME = /^[a-z0-9-_]{1,64}$/

interface ProjectRow {
  id: number
  name: string
  source: string
  source_type: 'local' | 'git'
  default_branch: string
  created_at: string
  forge_id: string | null
}

async function currentUser(request: FastifyRequest, forge: ForgeClient): Promise<AuthUser | null> {
  const token = readSession(request)
  if (!token) return null
  try {
    return await forge.me(token)
  } catch {
    return null
  }
}

function forgeProject(row: ProjectRow, user: AuthUser): Record<string, unknown> {
  return {
    owner_id: user.id,
    local_id: row.id,
    name: row.name,
    source: row.source,
    source_type: row.source_type,
    default_branch: row.default_branch,
    local_created_at: row.created_at,
  }
}

async function syncMissingProjects(
  forge: ForgeClient,
  db: Db,
  user: AuthUser,
  rows: ProjectRow[],
): Promise<void> {
  for (const row of rows) {
    if (row.forge_id) continue
    try {
      const forgeId = await forge.insert('projects', forgeProject(row, user))
      if (forgeId) db.prepare('UPDATE projects SET forge_id = ? WHERE id = ?').run(forgeId, row.id)
    } catch {
      // ForgeConsole may be offline: local projects stay usable.
    }
  }
}

function looksLikeGit(source: string): boolean {
  return /^(https?|ssh|git):\/\//.test(source) || /^[\w.-]+@[\w.-]+:/.test(source) || source.endsWith('.git')
}

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

export function projectRoutes(app: FastifyInstance, db: Db, forge: ForgeClient | null): void {
  app.get('/projects', async (request): Promise<ProjectWithLastBuild[]> => {
    const rows = db.prepare('SELECT * FROM projects ORDER BY name').all() as ProjectRow[]
    if (forge) {
      const user = await currentUser(request, forge)
      if (user) await syncMissingProjects(forge, db, user, rows)
    }
    return rows.map((row) => ({
      ...toProject(row),
      lastBuild: getLastBuildForProject(db, row.id),
    }))
  })

  app.post<{
    Body: {
      name?: unknown
      source?: unknown
      sourceType?: unknown
      defaultBranch?: unknown
    }
  }>('/projects', async (request, reply) => {
    const { name, source, sourceType, defaultBranch } = request.body ?? {}
    if (typeof name !== 'string' || !NAME.test(name)) {
      return fail(reply, 400, 'Le nom doit contenir uniquement des minuscules, chiffres, tirets ou underscores (64 max).')
    }
    if (typeof source !== 'string' || source.trim().length === 0) {
      return fail(reply, 400, 'La source du projet est obligatoire.')
    }
    if (sourceType !== undefined && sourceType !== 'local' && sourceType !== 'git') {
      return fail(reply, 400, 'Le type de source doit être « local » ou « git ».')
    }
    const type = sourceType ?? (looksLikeGit(source) ? 'git' : 'local')
    const branch = typeof defaultBranch === 'string' && defaultBranch.length > 0 ? defaultBranch : 'main'
    if (type === 'git' && !isSafeBranch(branch)) {
      return fail(reply, 400, `Nom de branche invalide : ${branch}`)
    }

    const user = forge ? await currentUser(request, forge) : null
    if (forge && !user) return fail(reply, 401, 'Connexion ForgeConsole requise.')

    if (type === 'local') {
      const path = resolveLocalSource(source)
      if (!existsSync(path) || !statSync(path).isDirectory()) {
        return fail(reply, 400, `Le dossier source est introuvable : ${path}`)
      }
      if (!existsSync(join(path, 'package.json'))) {
        return fail(reply, 400, 'Le dossier source ne contient pas de package.json.')
      }
    }

    const existing = db.prepare('SELECT id FROM projects WHERE name = ?').get(name)
    if (existing) return fail(reply, 409, `Un projet nommé « ${name} » existe déjà.`)

    const info = db
      .prepare('INSERT INTO projects (name, source, source_type, default_branch) VALUES (?, ?, ?, ?)')
      .run(name, source, type, branch)
    const project = getProject(db, Number(info.lastInsertRowid)) as Project

    if (type === 'local') {
      try {
        await readEasProfilesForProject(project)
      } catch (error) {
        db.prepare('DELETE FROM projects WHERE id = ?').run(project.id)
        return fail(reply, 400, (error as Error).message)
      }
    }

    if (forge && user) {
      const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(project.id) as ProjectRow
      try {
        const forgeId = await forge.insert('projects', forgeProject(row, user))
        if (forgeId) db.prepare('UPDATE projects SET forge_id = ? WHERE id = ?').run(forgeId, project.id)
      } catch (error) {
        db.prepare('DELETE FROM projects WHERE id = ?').run(project.id)
        return fail(reply, 502, `Synchronisation ForgeConsole impossible : ${(error as Error).message}`)
      }
    }

    return reply.code(201).send({ ...project, lastBuild: null } satisfies ProjectWithLastBuild)
  })

  app.delete<{ Params: { id: string } }>('/projects/:id', async (request, reply) => {
    const id = parseId(request.params.id)
    const row = id
      ? (db.prepare('SELECT id, forge_id FROM projects WHERE id = ?').get(id) as
          | { id: number; forge_id: string | null }
          | undefined)
      : undefined
    if (!row) return fail(reply, 404, 'Projet introuvable.')
    if (forge) {
      const user = await currentUser(request, forge)
      if (!user) return fail(reply, 401, 'Connexion ForgeConsole requise.')
      if (row.forge_id) {
        try {
          await forge.remove('projects', row.forge_id)
        } catch (error) {
          if (!(error instanceof ForgeError && error.status === 404)) {
            return fail(reply, 502, `Synchronisation ForgeConsole impossible : ${(error as Error).message}`)
          }
        }
      }
    }
    db.prepare('DELETE FROM projects WHERE id = ?').run(row.id)
    return reply.code(204).send()
  })

  app.get<{ Params: { id: string }; Querystring: { branch?: string } }>(
    '/projects/:id/profiles',
    async (request, reply) => {
      const id = parseId(request.params.id)
      const project = id ? getProject(db, id) : null
      if (!project) return fail(reply, 404, 'Projet introuvable.')
      const branch = request.query.branch || null
      if (branch && !isSafeBranch(branch)) return fail(reply, 400, `Nom de branche invalide : ${branch}`)
      try {
        return (await readEasProfilesForProject(project, branch)) satisfies EasProfile[]
      } catch (error) {
        return fail(reply, 400, (error as Error).message)
      }
    },
  )

  app.get<{ Params: { id: string } }>('/projects/:id/branches', async (request, reply) => {
    const id = parseId(request.params.id)
    const project = id ? getProject(db, id) : null
    if (!project) return fail(reply, 404, 'Projet introuvable.')
    try {
      const branches = await listBranches(project)
      return { branches, defaultBranch: project.defaultBranch } satisfies BranchesResponse
    } catch (error) {
      return fail(reply, 400, (error as Error).message)
    }
  })
}
