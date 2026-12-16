import type { AuthUser } from '@forgelocal/shared'
import type { ForgeConsoleConfig } from '../config.js'

export class ForgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readToken(body: unknown): string {
  if (isRecord(body)) {
    for (const key of ['token', 'access_token', 'jwt']) {
      if (typeof body[key] === 'string' && body[key]) return body[key]
    }
    if (isRecord(body.session) && typeof body.session.access_token === 'string') {
      return body.session.access_token
    }
  }
  throw new ForgeError(502, 'Réponse d’authentification ForgeConsole inattendue.')
}

function readUser(body: unknown): AuthUser {
  const row = isRecord(body) && isRecord(body.user) ? body.user : body
  if (!isRecord(row)) throw new ForgeError(502, 'Réponse utilisateur ForgeConsole inattendue.')
  const email = typeof row.email === 'string' ? row.email : ''
  const id = typeof row.id === 'string' ? row.id : email
  if (!email || !id) throw new ForgeError(502, 'Réponse utilisateur ForgeConsole inattendue.')
  return { id, email }
}

export class ForgeClient {
  constructor(private readonly config: ForgeConsoleConfig) {}

  private url(path: string): string {
    return `${this.config.baseUrl}/api/public/v1/${encodeURIComponent(this.config.projectKey)}${path}`
  }

  private async send(path: string, init: RequestInit = {}, token?: string): Promise<unknown> {
    const headers = new Headers(init.headers)
    headers.set('x-api-key', this.config.apiKey)
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
    if (token) headers.set('authorization', `Bearer ${token}`)
    const response = await fetch(this.url(path), { ...init, headers })
    const text = await response.text()
    let body: unknown = null
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
    }
    if (!response.ok) {
      const message = isRecord(body) && typeof body.error === 'string' ? body.error : `ForgeConsole ${response.status}`
      throw new ForgeError(response.status, message)
    }
    return body
  }

  async signup(email: string, password: string): Promise<void> {
    await this.send('/auth/signup', { method: 'POST', body: JSON.stringify({ email, password }) })
  }

  async login(email: string, password: string): Promise<string> {
    const body = await this.send('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) })
    return readToken(body)
  }

  async me(token: string): Promise<AuthUser> {
    return readUser(await this.send('/auth/me', { method: 'GET' }, token))
  }

  async insert(table: string, row: Record<string, unknown>): Promise<string | null> {
    const body = await this.send(`/${encodeURIComponent(table)}`, { method: 'POST', body: JSON.stringify(row) })
    if (!isRecord(body)) return null
    if (typeof body.id === 'string') return body.id
    if (isRecord(body.row) && typeof body.row.id === 'string') return body.row.id
    if (isRecord(body.data) && typeof body.data.id === 'string') return body.data.id
    return null
  }

  async remove(table: string, id: string): Promise<void> {
    await this.send(`/${encodeURIComponent(table)}/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }
}
