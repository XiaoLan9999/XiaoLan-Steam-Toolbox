import { request } from 'node:https'
import { Readable } from 'node:stream'
import { toolboxDeployment } from './toolbox-cloud-deployment'
import { syncOrigin } from './services/list-sync-client'

/** Only the bundled v2 service may use its packaged CA. Never add it to process or Electron trust. */
export function requestToolboxCloud(url: URL, options: RequestInit, deployment: { origin: string; caPem?: string } = toolboxDeployment): Promise<Response> {
  if (!deployment.caPem || url.protocol !== 'https:' || url.origin !== syncOrigin(deployment.origin) || !url.pathname.startsWith('/v2/'))
    return fetch(url, options)
  const ca = deployment.caPem
  return new Promise((resolve, reject) => {
    if (options.body != null && typeof options.body !== 'string') throw new Error('Unsupported request body')
    const call = request(url, { method: options.method, headers: Object.fromEntries(new Headers(options.headers)),
      agent: false, ca, rejectUnauthorized: true, signal: options.signal ?? undefined }, incoming => {
      const status = incoming.statusCode ?? 0
      if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
        incoming.destroy()
        reject(new Error('Unexpected service response'))
        return
      }
      const headers = new Headers()
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) for (const item of value) headers.append(name, item)
        else if (value !== undefined) headers.set(name, value)
      }
      const empty = status === 204 || status === 205 || options.method === 'HEAD'
      if (empty) incoming.resume()
      resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers }))
    })
    call.on('error', reject)
    call.end(options.body)
  })
}
