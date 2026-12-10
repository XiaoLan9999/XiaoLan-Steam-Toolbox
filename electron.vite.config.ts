import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

function cloudDeployment(): { origin: string; caPem?: string } {
  const origin = process.env.TOOLBOX_CLOUD_ORIGIN
  const caPath = process.env.TOOLBOX_CLOUD_CA_FILE
  if (!origin && !caPath) return { origin: 'http://127.0.0.1:47281' }
  const url = new URL(origin ?? '')
  if (url.protocol !== 'https:' || url.origin !== origin)
    throw new Error('TOOLBOX_CLOUD_ORIGIN must be a bare HTTPS origin')
  if (!caPath) return { origin }
  // Only the public certificate is embedded in the client. Never accept key material.
  const pem = readFileSync(caPath, 'utf8').trim()
  if (!/^-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----$/.test(pem))
    throw new Error('TOOLBOX_CLOUD_CA_FILE must contain one public CA certificate')
  const ca = new X509Certificate(pem)
  if (!ca.ca) throw new Error('A CA certificate is required')
  return { origin, caPem: ca.toString() }
}

export default defineConfig({
  main: {
    define: { __TOOLBOX_CLOUD_DEPLOYMENT__: JSON.stringify(cloudDeployment()) },
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react()]
  }
})
