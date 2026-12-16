import type { WebSocket } from 'ws'
import type { Build, BuildStatus, BuildStep, LogLine, WsEvent } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { getBuild } from '../db/index.js'
import { logFilePath, readLogLines } from '../worker/logs.js'

type Client = { socket: WebSocket; buildId: number | null }

export class WsHub {
  private readonly clients = new Set<Client>()

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
  ) {}

  attach(socket: WebSocket): void {
    const client: Client = { socket, buildId: null }
    this.clients.add(client)

    socket.on('message', (raw) => {
      try {
        const message = JSON.parse(String(raw)) as { type?: string; buildId?: unknown }
        if (message.type === 'subscribe' && Number.isInteger(message.buildId)) {
          this.subscribe(client, message.buildId as number)
        } else if (message.type === 'unsubscribe') {
          client.buildId = null
        }
      } catch {
        socket.send(JSON.stringify({ type: 'error', error: 'Message WebSocket invalide.' }))
      }
    })
    socket.on('close', () => this.clients.delete(client))
    socket.on('error', () => this.clients.delete(client))
  }

  private subscribe(client: Client, buildId: number): void {
    const build = getBuild(this.db, buildId)
    if (!build) {
      this.send(client, { type: 'error', error: 'Build introuvable.' })
      return
    }
    client.buildId = buildId
    for (const line of readLogLines(logFilePath(this.config, buildId))) {
      this.send(client, { type: 'build.log', buildId, ...line })
    }
    this.send(client, {
      type: 'build.status',
      buildId,
      status: build.status,
      step: build.currentStep,
      progress: build.progress,
    })
  }

  status(buildId: number, status: BuildStatus, step: BuildStep | null, progress: number): void {
    this.broadcast({ type: 'build.status', buildId, status, step, progress })
  }

  logs(buildId: number, lines: LogLine[]): void {
    for (const client of this.clients) {
      if (client.buildId !== buildId) continue
      for (const line of lines) this.send(client, { type: 'build.log', buildId, ...line })
    }
  }

  finished(buildId: number, status: 'success' | 'failed' | 'cancelled'): void {
    this.broadcast({ type: 'build.finished', buildId, status })
  }

  workers(android: 'ready' | 'busy' | 'down', ios: 'none' | 'ready' | 'busy'): void {
    this.broadcast({ type: 'workers.status', android, ios })
  }

  statusFor(build: Build): void {
    this.status(build.id, build.status, build.currentStep, build.progress)
  }

  private broadcast(event: WsEvent): void {
    for (const client of this.clients) this.send(client, event)
  }

  private send(client: Client, event: WsEvent | { type: 'error'; error: string }): void {
    if (client.socket.readyState === client.socket.OPEN) {
      client.socket.send(JSON.stringify(event))
    }
  }
}
