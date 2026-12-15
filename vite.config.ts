import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

// Keep PDF fonts, CMaps and codecs local in both development and packaged apps.
const pdfjsRoot = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
const assetDirectories = ['cmaps', 'standard_fonts', 'wasm']

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), {
    name: 'local-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (request, response, next) => {
        const [directory, name, extra] = (request.url || '').split('?')[0].split('/').filter(Boolean)
        if (extra || !assetDirectories.includes(directory) || !name || name === '..' || name.includes('\\')) return next()
        try {
          response.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream')
          response.end(readFileSync(join(pdfjsRoot, directory, name)))
        }
        catch { next() }
      })
    },
    generateBundle() {
      for (const directory of assetDirectories) {
        for (const name of readdirSync(join(pdfjsRoot, directory))) {
          this.emitFile({ type: 'asset', fileName: `pdfjs/${directory}/${name}`, source: readFileSync(join(pdfjsRoot, directory, name)) })
        }
      }
    },
  }, {
    name: 'offline-public-shell',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const files = new Set<string>(['/', '/theme-init.js', '/startup-recovery.js', '/favicon.svg'])
        const visit = (name: string) => {
          const chunk = bundle[name]
          if (chunk?.type !== 'chunk' || files.has(`/${name}`)) return
          files.add(`/${name}`)
          chunk.imports.forEach(visit)
        }
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === 'chunk' && chunk.isEntry) visit(chunk.fileName)
          if (chunk.type === 'asset' && chunk.fileName.endsWith('.css')) files.add(`/${chunk.fileName}`)
        }
        const assets = [...files].sort()
        const html = bundle['index.html']
        const worker = readFileSync(new URL('./src/sync/offline-worker.js', import.meta.url), 'utf8')
        const version = createHash('sha256').update(JSON.stringify(assets))
          .update(html?.type === 'asset' ? html.source : '').update(worker).digest('hex').slice(0, 16)
        this.emitFile({
          type: 'asset',
          fileName: 'offline-worker.js',
          source: worker.replace('/* OFFLINE_SHELL */ null', JSON.stringify({ version, assets })),
        })
      },
    },
  }],
  server: { port: 1420, strictPort: true, host: '127.0.0.1', watch: { ignored: ['**/src-tauri/target/**', '**/dist/**'] } },
  clearScreen: false,
})
