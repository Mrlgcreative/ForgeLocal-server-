import { createReadStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Branding, BrandingKind } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { getSetting, getSettings, saveSettings } from '../db/index.js'
import { fail } from '../lib/http.js'
import type { BuildQueue } from '../queue/queue.js'

const KEYS = [
  'android_home',
  'java_home',
  'artifacts_dir',
  'max_concurrent_builds',
  'auto_cleanup_enabled',
  'keep_builds_per_project',
  'build_mode',
  'build_timeout_minutes',
  'keep_failed_workspaces',
] as const

const BRANDING: Record<BrandingKind, { setting: string; extensions: string[] }> = {
  logo: { setting: 'branding_logo', extensions: ['.svg', '.png', '.jpg', '.jpeg', '.webp'] },
  favicon: { setting: 'branding_favicon', extensions: ['.svg', '.png', '.ico'] },
}

const IMAGE_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
}

function isBrandingKind(value: string): value is BrandingKind {
  return value === 'logo' || value === 'favicon'
}

function brandingFile(db: Db, kind: BrandingKind): string | null {
  const path = getSetting(db, BRANDING[kind].setting)
  return path && existsSync(path) ? path : null
}

function brandingState(db: Db): Branding {
  const logo = brandingFile(db, 'logo')
  const favicon = brandingFile(db, 'favicon')
  const url = (kind: BrandingKind, path: string | null) =>
    path ? `/api/branding/file/${kind}?v=${Math.round(statSync(path).mtimeMs)}` : null
  return { logoUrl: url('logo', logo), faviconUrl: url('favicon', favicon) }
}

function removeBrandingFile(db: Db, kind: BrandingKind): void {
  const path = brandingFile(db, kind)
  if (path) rmSync(path, { force: true })
}

function validate(key: string, value: string): string | null {
  if (key === 'max_concurrent_builds' || key === 'build_timeout_minutes' || key === 'keep_builds_per_project') {
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 600) return `Valeur invalide pour ${key}.`
    return null
  }
  if (key === 'auto_cleanup_enabled' || key === 'keep_failed_workspaces') {
    if (value !== '0' && value !== '1') return `Valeur invalide pour ${key}.`
    return null
  }
  if (key === 'build_mode') {
    if (value !== 'eas-local' && value !== 'gradle') return 'Le mode doit être « eas-local » ou « gradle ».'
    return null
  }
  if (key === 'artifacts_dir' && value.length > 0 && !isAbsolute(value)) {
    return 'Le dossier des artefacts doit être un chemin absolu.'
  }
  return null
}

export function settingsRoutes(
  app: FastifyInstance,
  db: Db,
  queue: BuildQueue,
  config: AppConfig,
): void {
  app.get('/settings', (): Record<string, string> => {
    const settings = getSettings(db)
    return Object.fromEntries(KEYS.filter((key) => key in settings).map((key) => [key, settings[key]!]))
  })

  app.put<{ Body: Record<string, unknown> }>('/settings', async (request, reply) => {
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail(reply, 400, 'Corps de requête invalide.')
    }
    const updates: Record<string, string> = {}
    for (const [key, raw] of Object.entries(body)) {
      if (!KEYS.includes(key as (typeof KEYS)[number])) return fail(reply, 400, `Réglage inconnu : ${key}`)
      const value = typeof raw === 'boolean' ? (raw ? '1' : '0') : String(raw)
      const error = validate(key, value)
      if (error) return fail(reply, 400, error)
      updates[key] = value
    }
    saveSettings(db, updates)
    queue.enqueue()
    const settings = getSettings(db)
    return Object.fromEntries(KEYS.filter((key) => key in settings).map((key) => [key, settings[key]!]))
  })

  app.get('/branding', (): Branding => brandingState(db))

  app.get<{ Params: { kind: string } }>('/branding/file/:kind', async (request, reply) => {
    const kind = request.params.kind
    if (!isBrandingKind(kind)) return fail(reply, 404, 'Image introuvable.')
    const path = brandingFile(db, kind)
    const mime = path ? IMAGE_TYPES[extname(path).toLowerCase()] : undefined
    if (!path || !mime) return fail(reply, 404, 'Image introuvable.')
    return reply
      .header('cache-control', 'private, max-age=3600')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'")
      .type(mime)
      .send(createReadStream(path))
  })

  app.post<{ Querystring: { kind?: string } }>('/branding', async (request, reply) => {
    const kind = request.query.kind ?? ''
    if (!isBrandingKind(kind)) return fail(reply, 400, 'Type d’image invalide (logo ou favicon).')
    let data
    try {
      data = await request.file()
    } catch (error) {
      return fail(reply, 400, `Upload invalide : ${(error as Error).message}`)
    }
    if (!data) return fail(reply, 400, 'Fichier image manquant.')
    const extension = extname(data.filename ?? '').toLowerCase()
    if (!BRANDING[kind].extensions.includes(extension)) {
      return fail(reply, 400, `Format non pris en charge (${BRANDING[kind].extensions.join(', ')}).`)
    }
    const buffer = await data.toBuffer()
    if (data.file.truncated || buffer.length > 2 * 1024 * 1024) {
      return fail(reply, 413, 'Image trop volumineuse (2 Mo maximum).')
    }
    const dir = join(config.home, 'branding')
    mkdirSync(dir, { recursive: true })
    removeBrandingFile(db, kind)
    const stored = join(dir, `${kind}${extension}`)
    writeFileSync(stored, buffer)
    saveSettings(db, { [BRANDING[kind].setting]: stored })
    return reply.code(201).send(brandingState(db))
  })

  app.delete<{ Params: { kind: string } }>('/branding/:kind', async (request, reply) => {
    const kind = request.params.kind
    if (!isBrandingKind(kind)) return fail(reply, 404, 'Image introuvable.')
    removeBrandingFile(db, kind)
    saveSettings(db, { [BRANDING[kind].setting]: '' })
    return brandingState(db)
  })
}
