import { createHmac, timingSafeEqual } from 'node:crypto'

export const INSTALL_TOKEN_TTL_MS = 3_600_000

interface InstallPayload {
  buildId: number
  exp: number
}

function signature(key: Buffer, payload: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url')
}

/** Short-lived HMAC token bound to one artifact, used by the QR install URL. */
export function createInstallToken(key: Buffer, buildId: number, now = Date.now()): string {
  const payload = Buffer.from(
    JSON.stringify({ buildId, exp: now + INSTALL_TOKEN_TTL_MS } satisfies InstallPayload),
  ).toString('base64url')
  return `${payload}.${signature(key, payload)}`
}

export function verifyInstallToken(
  key: Buffer,
  token: string,
  buildId: number,
  now = Date.now(),
): 'ok' | 'invalid' | 'expired' {
  const [payload, given] = token.split('.')
  if (!payload || !given) return 'invalid'
  const expected = signature(key, payload)
  const givenBuffer = Buffer.from(given)
  const expectedBuffer = Buffer.from(expected)
  if (
    givenBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(givenBuffer, expectedBuffer)
  ) {
    return 'invalid'
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      buildId?: unknown
      exp?: unknown
    }
    if (data.buildId !== buildId || typeof data.exp !== 'number') return 'invalid'
    return data.exp < now ? 'expired' : 'ok'
  } catch {
    return 'invalid'
  }
}
