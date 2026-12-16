import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AbortError } from '../lib/exec.js'
import { runAndroidBuild, collectArtifact } from './steps.js'
import type { BuildContext, BuildResult, BuildRunner } from './types.js'

class EasLocalRunner implements BuildRunner {
  runAndroid(_build: BuildContext['build'], ctx: BuildContext): Promise<BuildResult> {
    return runAndroidBuild(ctx)
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AbortError())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new AbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Builds a fake artifact without Gradle so J3/J4 can be tested on a machine without disk space. */
class FakeRunner implements BuildRunner {
  async runAndroid(_build: BuildContext['build'], ctx: BuildContext): Promise<BuildResult> {
    const workspace = join(ctx.config.workspacesDir, String(ctx.build.id))
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'package.json'), '{"name":"fake"}\n')

    ctx.step('prepare', 4)
    ctx.phase('spin-up')
    ctx.log.info(`[SETUP_WORKINGDIR] [fake] Préparation du projet ${ctx.project.name}`)
    await delay(400, ctx.signal)
    ctx.step('prepare', 10)
    ctx.phase('prepare-project')
    ctx.log.info('[PREPARE_PROJECT] [fake] Projet préparé')
    await delay(200, ctx.signal)
    ctx.step('install', 12)
    ctx.phase('install-dependencies')
    ctx.log.info('[INSTALL_DEPENDENCIES] [fake] npm ci')
    await delay(400, ctx.signal)
    ctx.step('install', 20)
    await delay(400, ctx.signal)
    ctx.step('install', 30)

    ctx.step('compile', 35)
    ctx.phase('bundle-js')
    ctx.log.info('[EAGER_BUNDLE] [fake] Bundle JavaScript')
    await delay(200, ctx.signal)
    ctx.phase('run-gradlew')
    for (const line of [
      '> Task :app:preBuild UP-TO-DATE',
      '> Task :app:compileDebugKotlin',
      '> Task :app:packageRelease',
      '> Task :app:assembleRelease',
      'BUILD SUCCESSFUL in 0s',
    ]) {
      ctx.log.info(`[RUN_GRADLEW] ${line}`)
      await delay(300, ctx.signal)
    }
    ctx.step('compile', 90)

    ctx.phase('upload-archive')
    ctx.log.info('[fake] Signature simulée (artefact de test)')
    ctx.step('sign', 95)

    const artifact = join(workspace, `app.${ctx.build.format}`)
    writeFileSync(artifact, `ForgeLocal fake ${ctx.build.format} for build ${ctx.build.id}\n`)
    ctx.step('collect', 96)
    return collectArtifact(ctx, artifact, ctx.build.format, ctx.build.commitSha)
  }
}

export function createRunner(fake: boolean): BuildRunner {
  return fake ? new FakeRunner() : new EasLocalRunner()
}
