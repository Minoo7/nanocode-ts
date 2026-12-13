import resume from 'nanocode-ts/nanocode_resume.wasm'
import front from 'nanocode-ts/nanocode_wasm_front.wasm'
import type * as App from '../App.ts'
import * as LocalWorkspace from './LocalWorkspace.ts'
import { composeEntry, type EntryOptions, type EntryReturnType } from './RunnerEntry.ts'

export * from '../App.ts'

export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  return composeEntry(options, {
    localWorkspace: LocalWorkspace.create,
    module: front,
    resumeModule: resume,
  })
}

export function createSplit<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  return composeEntry(options, {
    module: front,
    resumeModule: resume,
  })
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = EntryOptions<E>
  type ReturnType<E extends App.Env> = EntryReturnType<E>
  type Session = App.create.Session
}
