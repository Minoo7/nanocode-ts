import type * as SqlFileSystem from '../bash/SqlFileSystem.ts'

export type R2Bucket = {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>
  put(key: string, value: Uint8Array): Promise<unknown>
}

export function r2(bucket: R2Bucket, options: r2.Options = {}): SqlFileSystem.BlobStore {
  const prefix = options.prefix ?? 'cas/'
  return {
    async get(digest: string): Promise<Uint8Array | null> {
      const object = await bucket.get(prefix + digest)
      if (!object) return null
      return new Uint8Array(await object.arrayBuffer())
    },
    async put(digest: string, data: Uint8Array): Promise<void> {
      await bucket.put(prefix + digest, data)
    },
  }
}

export declare namespace r2 {
  type Options = {
    prefix?: string | undefined
  }
}
