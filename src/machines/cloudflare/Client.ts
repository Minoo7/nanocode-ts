import type * as App from '../../cloudflare/App.ts'
import * as Payment from '../Payment.ts'
import * as Tempo from '../Tempo.ts'
import { device, publicTarget, visitor, visitorHeader } from '../internal/AccountLite.ts'
import * as Egress from './Egress.ts'
import * as Env from './Env.ts'
import * as Keys from './internal/Keys.ts'

export { device, publicTarget, Tempo, visitor, visitorHeader }

export function create<E extends Env.Env>(options: create.Options<E>) {
  const { deposit, servers } = Payment.resolve({ inference: 'apiKey', ...options.payment })
  const scripts = options.scripts ?? false
  const handlers = Keys.handlers<E>(options.account)
  let archivesFetch: Promise<typeof globalThis.fetch> | undefined
  const nanocode: Pick<App.create.Options<E>, 'codeMode' | 'mcp'> = {
    ...(scripts
      ? {
          codeMode: {
            fetch: (authority: App.SessionAuthority, env: E) =>
              Env.paying(env, { account: authority.account_id }),
          },
        }
      : {
          codeMode: {
            fetch: () => {
              const sendArchives: typeof globalThis.fetch = async (input, init) => {
                const send = await (archivesFetch ??= import('../../bash/GitHub.ts').then((mod) =>
                  mod.archives(),
                ))
                return send(input, init)
              }
              return sendArchives
            },
          },
        }),
    ...(servers.length
      ? {
          mcp: {
            servers: [...servers],
            fetch: (authority: App.SessionAuthority, env: E) =>
              Env.paying(env, { account: authority.account_id }),
          },
        }
      : {}),
  }

  async function fetch(request: Request, env: E): Promise<Response | undefined> {
    const { pathname } = new URL(request.url)
    return Keys.relay(request, pathname) ?? Keys.routes(handlers, request, env, pathname)
  }

  function egress(fallback: (env: E) => App.PrivateBinding): (env: E) => App.PrivateBinding {
    return (env) => ({
      fetch: (request) =>
        Egress.paid(request) ? Egress.create(env).fetch(request) : fallback(env).fetch(request),
    })
  }

  return {
    deposit,
    egress,
    fetch,
    nanocode,
    scripts,
    servers,
  }
}

export declare namespace create {
  type Options<E extends Env.Env> = {
    account: Keys.Account<E>
    payment?: Payment.Config
    scripts?: boolean
  }
}
