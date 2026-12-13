import { DurableObject } from 'cloudflare:workers'
import {
  create as createAccount,
  type Account,
  envelope,
  json,
  type KeyRecord,
  rpc,
  type Store,
  verify,
  type VerifyBody,
  type VerifyKeyResult,
} from '../Account.ts'
import * as Mcp from '../Mcp.ts'
import type * as Payment from '../Payment.ts'
import * as Client from './Client.ts'
import type * as Env from './Env.ts'
import type * as Keys from './internal/Keys.ts'

function kvStore(kv: SyncKvStorage): Store {
  return {
    get: async <T>(key: string) => kv.get<T>(key),
    put: async (key, value) => kv.put(key, value),
    delete: async (key) => kv.delete(key),
    list: async <T>(prefix: string) => [...kv.list<T>({ prefix })],
    update: async <T>(key: string, change: (value: T | undefined) => T) => {
      const next = change(kv.get<T>(key))
      kv.put(key, next)
      return next
    },
  }
}

export class Wallet extends DurableObject<Env.Env> {
  protected deposit: Payment.Deposit | undefined = undefined
  protected kv = false
  protected servers: readonly Mcp.Server[] = Mcp.servers
  protected scripts = true
  protected sponsor: ((env: Env.Env) => Payment.Sponsor | undefined) | undefined = undefined
  private holder?: Account

  private core(): Account {
    this.holder ??= createAccount({
      deposit: this.deposit,
      kv: this.kv,
      store: kvStore(this.ctx.storage.kv),
      secret: this.env.KEY_SECRET,
      servers: this.servers,
      scripts: this.scripts,
      sponsor: this.sponsor?.(this.env),
      ...(this.env.TEMPO_RPC ? { rpc: this.env.TEMPO_RPC } : {}),
    })
    return this.holder
  }

  register(record: KeyRecord, issue = true) {
    return this.core().register(record, issue)
  }
  authenticate(hash: string) {
    return this.core().authenticate(hash)
  }
  async verifyKey(body: VerifyBody): Promise<VerifyKeyResult> {
    const verified = await verify(body, this.env.TEMPO_RPC ?? rpc)
    if (verified instanceof Response) {
      return { body: await verified.text(), ok: false, status: verified.status }
    }
    return { ok: true, value: verified }
  }
  status() {
    return this.core().status()
  }
  close() {
    return this.core().close()
  }
  logout() {
    return this.core().logout()
  }
  warm() {
    return this.core().warm()
  }
  setSecret(name: string, value: string | null) {
    return this.core().setSecret(name, value)
  }
  secretNames() {
    return this.core().secretNames()
  }
  secrets(names: string[]) {
    return this.core().secrets(names)
  }
  files(session: string) {
    return this.core().files(session)
  }
  allFiles() {
    return this.core().allFiles()
  }
  readFile(session: string, path: string) {
    return this.core().readFile(session, path)
  }
  writeFile(session: string, path: string, content: string) {
    return this.core().writeFile(session, path, content)
  }
  deleteFile(session: string, path: string) {
    return this.core().deleteFile(session, path)
  }

  async fetch(request: Request): Promise<Response> {
    const parsed = await envelope(request, this.servers)
    if (!parsed) return json({ error: 'not_found' }, 404)
    return this.core().send(parsed.kind, parsed.target, parsed.init)
  }
}

export function subclass<E extends Env.Env>(options: subclass.Options<E>): typeof Wallet {
  const scripts = options.scripts ?? true
  const sponsor = options.sponsor
  return class extends Wallet {
    protected override deposit = options.deposit
    protected override kv = options.kv ?? false
    protected override servers = options.servers
    protected override scripts = scripts
    protected override sponsor = sponsor && ((env: Env.Env) => sponsor(env as E))
  }
}

export declare namespace subclass {
  type Options<E extends Env.Env = Env.Env> = {
    deposit?: Payment.Deposit | undefined
    kv?: boolean | undefined
    scripts?: boolean | undefined
    servers: readonly Mcp.Server[]
    sponsor?: ((env: E) => Payment.Sponsor | undefined) | undefined
  }
}

export function create<E extends Env.Env>(options: create.Options<E>) {
  const client = Client.create<E>({
    account: options.account,
    ...(options.payment ? { payment: options.payment } : {}),
    ...(options.scripts !== undefined ? { scripts: options.scripts } : {}),
  })
  return {
    Wallet: subclass<E>({
      deposit: client.deposit,
      kv: options.kv,
      scripts: client.scripts,
      servers: client.servers,
      sponsor: options.sponsor,
    }),
    egress: client.egress,
    fetch: client.fetch,
    nanocode: client.nanocode,
    servers: client.servers,
    scripts: client.scripts,
  }
}

export declare namespace create {
  type Options<E extends Env.Env> = {
    account: Keys.Account<E>
    kv?: boolean
    payment?: Payment.Config
    scripts?: boolean
    sponsor?: (env: E) => Payment.Sponsor | undefined
  }
}
