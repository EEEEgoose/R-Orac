import { build } from 'esbuild'
import { networkInterfaces } from 'node:os'
import { isIPv4 } from 'node:net'
import { readFileSync, writeFileSync } from 'node:fs'

const wiredOrWifi = Object.entries(networkInterfaces())
  .filter(([name]) => /^en\d+$/.test(name))
  .flatMap(([, rows]) => rows)
const host = process.env.RORCA_HOST || wiredOrWifi.find(row => row.family === 'IPv4' && !row.internal)?.address
if (!isIPv4(host)) throw Error('请用 RORCA_HOST 指定运行 Orca 的电脑 IPv4 地址')

const manifest = JSON.parse(readFileSync('manifest.template.json','utf8'))
manifest.networkHosts = [host]
writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n')
await build({
  entryPoints: ['transport/client.ts'],
  outfile: 'src/transport.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  external: ['node:crypto'],
  alias: {
    tweetnacl: './transport/nacl.mjs',
    '@noble/hashes/sha256': './transport/hash.ts',
    '@noble/hashes/hkdf': './transport/hash.ts'
  },
  define: { __ORCA_HOST__: JSON.stringify(host) }
})
