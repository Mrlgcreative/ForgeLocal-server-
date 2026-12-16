import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { openDatabase } from './db/index.js'
import { BuildQueue } from './queue/queue.js'
import { loadOrCreateKey, Secrets } from './security/crypto.js'
import { createRunner } from './worker/runner.js'
import { WsHub } from './ws/hub.js'

async function main(): Promise<void> {
  const config = loadConfig()
  const db = openDatabase(config)
  const hub = new WsHub(config, db)
  const secrets = new Secrets(loadOrCreateKey(config))
  const queue = new BuildQueue(config, db, hub, createRunner(config.fakeRunner), secrets)
  const app = await buildApp({ config, db, queue, hub, secrets })

  queue.start()
  await app.listen({ host: config.host, port: config.port })

  app.log.info(`ForgeLocal écoute sur http://${config.host}:${config.port}`)
  app.log.info(`Données : ${config.home}`)
  if (config.lan) app.log.info(`Mode LAN : jeton d’accès dans ${config.accessTokenFile}`)
  if (config.fakeRunner) app.log.info('Mode test : les builds sont simulés (FORGELOCAL_FAKE_RUNNER=1).')

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(`Arrêt demandé (${signal})…`)
    await queue.stop()
    await app.close()
    db.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown('SIGINT'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  console.error(`ForgeLocal n’a pas pu démarrer : ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
