import { createReadStream, existsSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { BuildWithProject } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { getBuildWithProject } from '../db/index.js'
import { fail } from '../lib/http.js'
import type { Secrets } from '../security/crypto.js'

type Found = { build: BuildWithProject; path: string } | { status: number; message: string }

function findArtifact(db: Db, config: AppConfig, id: number): Found {
  const build = Number.isInteger(id) ? getBuildWithProject(db, id) : null
  if (!build) return { status: 404, message: 'Build introuvable.' }
  if (build.status !== 'success' || !build.artifactPath) {
    return { status: 404, message: 'Aucun artefact disponible pour ce build.' }
  }
  const path = resolve(build.artifactPath)
  if (!path.startsWith(resolve(config.artifactsDir) + sep) || !existsSync(path)) {
    return { status: 404, message: 'Artefact introuvable sur le disque.' }
  }
  return { build, path }
}

function artifactFileName(build: BuildWithProject): string {
  return `${build.projectName.replace(/[^a-z0-9-_]/gi, '-')}-${build.id}.${build.format}`
}

export function artifactRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  secrets: Secrets,
): void {
  app.get<{ Params: { buildId: string } }>('/artifacts/:buildId/download', async (request, reply) => {
    const found = findArtifact(db, config, Number(request.params.buildId))
    if ('status' in found) return fail(reply, found.status, found.message)
    return reply
      .header('content-length', statSync(found.path).size)
      .header('content-disposition', `attachment; filename="${artifactFileName(found.build)}"`)
      .type('application/octet-stream')
      .send(createReadStream(found.path))
  })

  app.get<{ Params: { buildId: string } }>(
    '/artifacts/:buildId/install-token',
    async (request, reply) => {
      const found = findArtifact(db, config, Number(request.params.buildId))
      if ('status' in found) return fail(reply, found.status, found.message)
      if (found.build.format !== 'apk') {
        return fail(reply, 400, 'L’installation directe nécessite un APK.')
      }
      return { token: secrets.installToken(found.build.id), expiresIn: 3600 }
    },
  )

  // Public route (exempted from the LAN token): the signed token authorizes one artifact.
  app.get<{ Params: { buildId: string }; Querystring: { token?: string } }>(
    '/artifacts/:buildId/install',
    async (request, reply) => {
      const id = Number(request.params.buildId)
      const found = findArtifact(db, config, id)
      if ('status' in found) return fail(reply, found.status, found.message)
      if (found.build.format !== 'apk') {
        return fail(reply, 400, 'L’installation directe nécessite un APK.')
      }
      const verdict = secrets.verifyInstallToken(request.query.token ?? '', id)
      if (verdict === 'expired') return fail(reply, 403, 'Ce lien d’installation a expiré.')
      if (verdict !== 'ok') return fail(reply, 403, 'Jeton d’installation invalide.')
      return reply
        .header('content-length', statSync(found.path).size)
        .header('content-disposition', `inline; filename="${artifactFileName(found.build)}"`)
        .type('application/vnd.android.package-archive')
        .send(createReadStream(found.path))
    },
  )
}
