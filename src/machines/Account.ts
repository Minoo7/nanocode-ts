import type * as Core from './internal/Core.ts'
import type * as Mcp from './Mcp.ts'
import type * as Payment from './Payment.ts'
import {
  type KeysOptions as BaseKeysOptions,
  keys as baseKeys,
  rpc,
  type Store,
  type VerifiedKey,
  type VerifyBody,
} from './internal/AccountLite.ts'

export {
  device,
  digest,
  envelope,
  forward,
  hex,
  json,
  mach,
  paying,
  publicTarget,
  rpc,
  sealer,
  visitor,
  visitorHeader,
  type Holder,
  type Init,
  type KeyRecord,
  type Status,
  type Store,
  type VerifiedKey,
  type VerifyBody,
  type VerifyKeyResult,
} from './internal/AccountLite.ts'

export function create(options: create.Options): Account {
  let loading: Promise<Account> | undefined
  const core = () =>
    (loading ??= import('./internal/Core.ts').then((module) => module.create(options)))
  return {
    allFiles: async () => (await core()).allFiles(),
    authenticate: async (hash) => (await core()).authenticate(hash),
    close: async () => (await core()).close(),
    deleteFile: async (session, path) => (await core()).deleteFile(session, path),
    files: async (session) => (await core()).files(session),
    logout: async () => (await core()).logout(),
    readFile: async (session, path) => (await core()).readFile(session, path),
    record: async () => (await core()).record(),
    register: async (next, issue) => (await core()).register(next, issue),
    secretNames: async () => (await core()).secretNames(),
    secrets: async (names) => (await core()).secrets(names),
    send: async (kind, target, init) => (await core()).send(kind, target, init),
    setSecret: async (name, value) => (await core()).setSecret(name, value),
    status: async () => (await core()).status(),
    warm: async () => (await core()).warm(),
    writeFile: async (session, path, content) => (await core()).writeFile(session, path, content),
  }
}

export declare namespace create {
  type Options = {
    deposit?: Payment.Deposit | undefined
    fetch?: typeof fetch
    kv?: boolean | undefined
    rpc?: string
    scripts?: boolean
    secret: string | undefined
    servers?: readonly Mcp.Server[]
    sponsor?: Payment.Sponsor | undefined
    store: Store
  }
}

export type Account = ReturnType<typeof Core.create>

export async function verify(body: VerifyBody, endpoint = rpc): Promise<VerifiedKey | Response> {
  return (await import('./internal/Core.ts')).verify(body, endpoint)
}

export type KeysOptions<E> = Omit<BaseKeysOptions<E>, 'verify'> & {
  verify?: BaseKeysOptions<E>['verify'] | undefined
}

export function keys<E>(options: KeysOptions<E>) {
  return baseKeys<E>({
    ...options,
    verify: options.verify ?? ((body, env) => verify(body, options.rpc?.(env) ?? rpc)),
  })
}
