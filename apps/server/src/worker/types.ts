import type { Build, BuildFormat, BuildPhase, BuildStep, LogLevel, Project } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'

export interface BuildKeystore {
  filePath: string
  alias: string
  storePassword: string
  keyPassword: string
}

export interface BuildContext {
  build: Build
  project: Project
  config: AppConfig
  settings: Record<string, string>
  signal: AbortSignal
  keystore: BuildKeystore | null
  envVars: Array<{ name: string; value: string }>
  log: {
    info(message: string): void
    error(message: string): void
    write(level: LogLevel, message: string): void
  }
  /** Updates the current step and (optionally) the global progress, never decreasing. */
  step(step: BuildStep, progress?: number): void
  /** Changes the fine-grained log phase stamped on subsequent lines. */
  phase(phase: BuildPhase): void
  setCommit(sha: string | null): void
}

export interface BuildResult {
  artifactPath: string
  artifactSize: number
  commitSha: string | null
}

export interface BuildRunner {
  runAndroid(build: Build, ctx: BuildContext): Promise<BuildResult>
}

export function artifactFileName(format: BuildFormat): string {
  return `app.${format}`
}
