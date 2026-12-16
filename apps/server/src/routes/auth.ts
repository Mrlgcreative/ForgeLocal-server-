import type { FastifyInstance, FastifyReply } from 'fastify'
import type { AuthStatus } from '@forgelocal/shared'
import { ForgeError, type ForgeClient } from '../forge/client.js'
import { fail } from '../lib/http.js'
import { clearSessionCookie, readSession, sessionCookie } from '../lib/session.js'

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const cause = (error as Error & { cause?: unknown }).cause
  const text = [
    error.message,
    cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '',
  ].join(' ')
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(
    text,
  )
}

function forgeUnavailable(reply: FastifyReply, prefix = ''): FastifyReply {
  return fail(
    reply,
    502,
    `${prefix}ForgeConsole est injoignable. Vérifiez votre connexion internet, puis réessayez.`,
  )
}

function readCredentials(body: unknown): { email: string; password: string } | null {
  if (typeof body !== 'object' || body === null) return null
  const { email, password } = body as { email?: unknown; password?: unknown }
  if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) return null
  return { email: email.trim(), password }
}

export function authRoutes(app: FastifyInstance, forge: ForgeClient | null): void {
  app.get('/auth/status', async (request, reply): Promise<AuthStatus> => {
    if (!forge) return { configured: false, user: null }
    const token = readSession(request)
    if (!token) return { configured: true, user: null }
    try {
      return { configured: true, user: await forge.me(token) }
    } catch (error) {
      // The account may have been deleted or the JWT may have expired: drop the cookie.
      if (error instanceof ForgeError && error.status === 401) {
        reply.header('set-cookie', clearSessionCookie())
      }
      return { configured: true, user: null }
    }
  })

  app.post('/auth/login', async (request, reply) => {
    if (!forge) return fail(reply, 503, 'ForgeConsole n’est pas configuré.')
    const input = readCredentials(request.body)
    if (!input) return fail(reply, 400, 'Email et mot de passe requis.')
    try {
      const token = await forge.login(input.email, input.password)
      const user = await forge.me(token)
      reply.header('set-cookie', sessionCookie(token))
      return { configured: true, user } satisfies AuthStatus
    } catch (error) {
      if (isNetworkError(error)) return forgeUnavailable(reply)
      if (error instanceof ForgeError && error.status >= 400 && error.status < 500) {
        return fail(reply, 401, 'Email ou mot de passe incorrect.')
      }
      throw error
    }
  })

  app.post('/auth/signup', async (request, reply) => {
    if (!forge) return fail(reply, 503, 'ForgeConsole n’est pas configuré.')
    const input = readCredentials(request.body)
    if (!input) return fail(reply, 400, 'Email et mot de passe requis.')
    try {
      await forge.signup(input.email, input.password)
    } catch (error) {
      if (isNetworkError(error)) return forgeUnavailable(reply, 'Inscription impossible : ')
      if (error instanceof ForgeError && error.status >= 400 && error.status < 500) {
        return fail(reply, 400, 'Inscription impossible : email déjà utilisé ou mot de passe refusé.')
      }
      throw error
    }
    try {
      const token = await forge.login(input.email, input.password)
      const user = await forge.me(token)
      reply.header('set-cookie', sessionCookie(token))
      return { configured: true, user } satisfies AuthStatus
    } catch (error) {
      if (isNetworkError(error)) {
        return forgeUnavailable(reply, 'Compte créé, mais connexion impossible : ')
      }
      return fail(reply, 502, 'Compte créé, mais connexion impossible. Réessaie de te connecter.')
    }
  })

  app.post('/auth/logout', async (_request, reply) => {
    reply.header('set-cookie', clearSessionCookie())
    return reply.code(204).send()
  })
}
