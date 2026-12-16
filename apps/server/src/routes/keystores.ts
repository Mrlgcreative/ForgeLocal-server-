import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Keystore } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { getProject } from '../db/index.js'
import { fail } from '../lib/http.js'
import type { Secrets } from '../security/crypto.js'
import { exportProjectKeystore } from '../worker/keystore.js'

export interface KeystoreRow {
  id: number
  project_id: number | null
  name: string
  alias: string
  file_path: string
  store_password_enc: string
  key_password_enc: string
  created_at: string
}

export function toKeystore(row: KeystoreRow): Keystore {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    filePath: join('keystores', basename(row.file_path)),
    alias: row.alias,
    createdAt: row.created_at,
  }
}

export function getKeystoreRow(db: Db, id: number): KeystoreRow | null {
  return (
    (db.prepare('SELECT * FROM keystores WHERE id = ?').get(id) as KeystoreRow | undefined) ??
    null
  )
}

function readField(fields: Record<string, unknown>, name: string): string {
  const raw = fields[name]
  const entry = Array.isArray(raw) ? raw[0] : raw
  if (!entry || typeof entry !== 'object' || !('value' in entry)) return ''
  const value = (entry as { value: unknown }).value
  return typeof value === 'string' ? value : ''
}

export function keystoreRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  secrets: Secrets,
): void {
  app.get('/keystores', async (): Promise<Keystore[]> => {
    const rows = db
      .prepare('SELECT * FROM keystores ORDER BY id DESC')
      .all() as KeystoreRow[]
    return rows.map(toKeystore)
  })

  app.post('/keystores', async (request: FastifyRequest, reply) => {
    let data
    try {
      data = await request.file()
    } catch (error) {
      return fail(reply, 400, `Upload invalide : ${(error as Error).message}`)
    }
    if (!data) return fail(reply, 400, 'Fichier keystore manquant.')

    const fields = data.fields as unknown as Record<string, unknown>
    const alias = readField(fields, 'alias').trim()
    const storePassword = readField(fields, 'storePassword')
    const keyPassword = readField(fields, 'keyPassword') || storePassword
    const projectRaw = readField(fields, 'projectId').trim()
    const projectId = projectRaw === '' ? null : Number(projectRaw)
    const extension = extname(data.filename ?? '').toLowerCase()
    const name =
      readField(fields, 'name').trim() ||
      basename(data.filename ?? 'keystore', extension)

    if (!/^[\w.-]{1,64}$/.test(name)) {
      return fail(reply, 400, 'Le nom doit contenir uniquement des lettres, chiffres, tirets, points ou underscores (64 max).')
    }
    if (!alias) return fail(reply, 400, "L'alias du keystore est obligatoire.")
    if (!storePassword) return fail(reply, 400, 'Le mot de passe du keystore est obligatoire.')
    if (projectId !== null && (!Number.isInteger(projectId) || projectId <= 0)) {
      return fail(reply, 400, 'Projet invalide.')
    }
    if (projectId !== null && !getProject(db, projectId)) {
      return fail(reply, 404, 'Projet introuvable.')
    }
    if (extension !== '.jks' && extension !== '.keystore' && extension !== '.p12') {
      return fail(reply, 400, 'Format de keystore non pris en charge (.jks, .keystore ou .p12).')
    }

    const buffer = await data.toBuffer()
    if (data.file.truncated) return fail(reply, 413, 'Keystore trop volumineux (10 Mo maximum).')

    const original = basename(data.filename ?? `keystore${extension}`).replace(/[^\w.-]/g, '_')
    const dir = join(config.keystoresDir, randomUUID())
    mkdirSync(dir, { recursive: true })
    const stored = join(dir, original)
    writeFileSync(stored, buffer, { mode: 0o600 })

    let info
    try {
      info = db
        .prepare(
          `INSERT INTO keystores (project_id, name, alias, file_path, store_password_enc, key_password_enc)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          name,
          alias,
          stored,
          secrets.encrypt(storePassword),
          secrets.encrypt(keyPassword),
        )
    } catch (cause) {
      rmSync(dir, { recursive: true, force: true })
      throw cause
    }
    const row = getKeystoreRow(db, Number(info.lastInsertRowid))!
    return reply.code(201).send(toKeystore(row))
  })

  app.delete<{ Params: { id: string } }>('/keystores/:id', async (request, reply) => {
    const id = Number(request.params.id)
    const row = Number.isInteger(id) ? getKeystoreRow(db, id) : null
    if (!row) return fail(reply, 404, 'Keystore introuvable.')
    const used = db
      .prepare('SELECT COUNT(*) AS count FROM builds WHERE keystore_id = ?')
      .get(id) as { count: number }
    if (used.count > 0) {
      return fail(reply, 409, 'Ce keystore est utilisé par un build : suppression impossible.')
    }
    rmSync(dirname(row.file_path), { recursive: true, force: true })
    db.prepare('DELETE FROM keystores WHERE id = ?').run(id)
    return reply.code(204).send()
  })

  app.post<{ Params: { id: string }; Body: { destination?: unknown } }>(
    '/projects/:id/keystore/export',
    async (request, reply) => {
      const id = Number(request.params.id)
      const project = Number.isInteger(id) ? getProject(db, id) : null
      if (!project) return fail(reply, 404, 'Projet introuvable.')
      const destination = request.body?.destination
      if (
        typeof destination !== 'string' ||
        destination.trim() === '' ||
        !isAbsolute(destination.trim())
      ) {
        return fail(reply, 400, 'Le dossier de sauvegarde doit être un chemin absolu.')
      }
      try {
        return exportProjectKeystore(project, config.home, destination.trim())
      } catch (error) {
        return fail(reply, 400, (error as Error).message)
      }
    },
  )
}
