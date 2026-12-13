import * as Bash from '../../bash/Bash.ts'
import * as GitHub from '../../bash/GitHub.ts'
import * as Mount from '../../bash/Mount.ts'
import type * as Python from '../../bash/Python.ts'
import * as PythonSci from '../../bash/PythonSci.ts'
import * as Sources from '../../bash/Sources.ts'
import * as SqlFileSystem from '../../bash/SqlFileSystem.ts'
import type * as Contracts from '../../Contracts.ts'
import * as InstructionsCache from '../../internal/InstructionsCache.ts'
import type * as App from '../App.ts'
import * as IsolateMemory from './IsolateMemory.ts'

const pythonDataPath = '/nanocode-ts/python.data'

async function assetData(env: unknown): Promise<ArrayBuffer | undefined> {
  const assets = (env as { ASSETS?: { fetch(input: string): Promise<Response> } } | undefined)
    ?.ASSETS
  if (!assets) return undefined
  const response = await assets.fetch('https://assets.invalid' + pythonDataPath)
  if (!response.ok) throw new Error('ASSETS answered ' + response.status + ' for ' + pythonDataPath)
  return response.arrayBuffer()
}

function sciOption(
  sci: Python.Sci | { fetch(input: string, init?: RequestInit): Promise<Response> } | undefined,
): { sci?: Python.Sci } {
  if (!sci) return {}
  return { sci: 'run' in sci || 'module' in sci ? sci : PythonSci.remote(sci) }
}

export async function create<E extends App.Env>(
  options: create.Options<E>,
): Promise<Pick<Bash.Bash, 'cwd' | 'workspace'>> {
  const {
    authority,
    cellFetch,
    env,
    plainWorkspace,
    pythonCpuMs,
    pythonStepsPerMs,
    scope,
    sql,
    workspace,
    workspaceEmpty,
    workspaceFileBytes,
    workspaceInstructions,
    workspaceMemoryBytes,
  } = options

  const sources = Sources.create({
    archive:
      workspace?.github?.archive === false
        ? undefined
        : (workspace?.github?.archive ??
          ((owner, repo, ref) => GitHub.codeload({ owner, ref, repo }))),
    fetch: cellFetch,
    maxBytes: 32 * 1024 * 1024,
    maxFileBytes: workspace?.maxFileBytes ?? workspaceFileBytes,
    token: workspace?.github?.token,
  })
  const blobs = workspace?.blobs?.(authority, env)
  const storage = SqlFileSystem.create(sql, {
    ...(blobs ? { blobs } : {}),
    cache: true,
    ...(workspace?.externalThresholdBytes !== undefined
      ? { externalThresholdBytes: workspace.externalThresholdBytes }
      : {}),
    ...(plainWorkspace && workspaceEmpty ? { empty: true } : {}),
    maxFileBytes: workspace?.maxFileBytes ?? workspaceFileBytes,
    scope,
    sources,
  })
  const fs = workspace?.mounts
    ? Mount.create(storage, { mounts: workspace.mounts(authority, env) })
    : storage
  const resolved = await workspace?.resolve?.({ authority, env, fs })
  const cwd = resolved?.cwd ?? workspace?.cwd ?? '/workspace'
  if (plainWorkspace && cwd === '/workspace' && workspaceInstructions !== undefined) {
    InstructionsCache.seed(storage, cwd, workspaceInstructions ?? undefined)
  }
  const baseEnv =
    typeof workspace?.env === 'function' ? await workspace.env(authority, env) : workspace?.env
  const shellEnv = baseEnv || resolved?.env ? { ...baseEnv, ...resolved?.env } : undefined
  const commands =
    typeof workspace?.commands === 'function'
      ? workspace.commands(authority, env)
      : workspace?.commands
  const pythonModule =
    workspace?.pythonModule && workspace.pythonModule !== false
      ? workspace.pythonModule
      : undefined
  const pythonService = workspace?.python?.(env)
  const sci = pythonService
    ? { ...PythonSci.rpc(pythonService), mode: 'all' as const }
    : workspace?.pythonSci?.(env)
  const python =
    pythonModule || sci || workspace?.pythonUnavailable
      ? {
          cpuMs: workspace?.pythonCpuMs ?? pythonCpuMs,
          data: workspace?.pythonData ? () => workspace.pythonData!(env) : () => assetData(env),
          maxConcurrency: 1,
          maxRetainBytes: Math.floor(workspaceMemoryBytes * 0.75),
          module: pythonService ? false : pythonModule,
          ...sciOption(sci),
          stepsPerMs: pythonStepsPerMs,
          unavailable: workspace?.pythonUnavailable,
        }
      : undefined
  if (pythonModule) {
    void import('../../bash/internal/commands/rustpython.ts').then((mod) => {
      IsolateMemory.registerOverhead('python', mod.retainedBytes)
    })
  }
  if (workspace?.psh) {
    void import('../../bash/internal/Psh.ts').then((mod) => {
      IsolateMemory.registerOverhead('psh', mod.retainedBytes)
    })
  }
  return Bash.create({
    ...(commands ? { commands } : {}),
    cwd,
    ...(shellEnv ? { env: shellEnv } : {}),
    fetch: cellFetch,
    ...(workspace?.files ? { files: workspace.files } : {}),
    fs,
    github: { archive: false, ...workspace?.github },
    limits: { maxMemoryBytes: workspaceMemoryBytes, ...workspace?.limits },
    ...(workspace?.psh ? { psh: workspace.psh } : {}),
    ...(python ? { python } : {}),
    ...(workspace?.interpreter && workspace.interpreter !== false
      ? { wasm: { interpreter: workspace.interpreter } }
      : {}),
  })
}

export declare namespace create {
  type Options<E extends App.Env> = {
    authority: App.SessionAuthority
    cellFetch: typeof fetch
    env: E
    plainWorkspace: boolean
    pythonCpuMs: number
    pythonStepsPerMs: number
    scope: string
    sql: Contracts.SqlHost
    workspace: Exclude<App.create.Options<E>['workspace'], false>
    workspaceEmpty: boolean | undefined
    workspaceFileBytes: number
    workspaceInstructions: string | null | undefined
    workspaceMemoryBytes: number
  }
}
