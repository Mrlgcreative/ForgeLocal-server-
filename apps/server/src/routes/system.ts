import type { FastifyInstance } from 'fastify'
import type { SystemCheck } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import { systemCheck } from '../system/check.js'

export function systemRoutes(app: FastifyInstance, config: AppConfig): void {
  app.get('/system/check', (): Promise<SystemCheck> => systemCheck(config))
}
