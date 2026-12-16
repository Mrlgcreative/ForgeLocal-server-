import type { FastifyReply } from 'fastify'

export function fail(reply: FastifyReply, code: number, message: string): FastifyReply {
  return reply.code(code).send({ error: message })
}
