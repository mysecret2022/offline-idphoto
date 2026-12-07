import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import fs from 'fs'
import path from 'path'

function ortWasmPlugin(): Plugin {
  const ortDistDir = path.resolve(__dirname, 'node_modules/onnxruntime-web/dist')
  const ortFiles = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']

  return {
    name: 'ort-wasm-copy',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url || '').split('?')[0]
        const fileName = reqPath.startsWith('/') ? reqPath.slice(1) : reqPath
        if (ortFiles.includes(fileName)) {
          const filePath = path.join(ortDistDir, fileName)
          if (fs.existsSync(filePath)) {
            res.setHeader(
              'Content-Type',
              fileName.endsWith('.wasm') ? 'application/wasm' : 'application/javascript'
            )
            fs.createReadStream(filePath).pipe(res)
            return
          }
        }
        next()
      })
    },
    generateBundle(_, bundle) {
      for (const key of Object.keys(bundle)) {
        if (/^assets\/ort-wasm-.*\.(wasm|mjs)$/.test(key)) {
          delete bundle[key]
        }
      }
    },
    closeBundle() {
      const distDir = path.resolve(__dirname, 'dist')
      fs.mkdirSync(distDir, { recursive: true })
      for (const fileName of ortFiles) {
        const src = path.join(ortDistDir, fileName)
        const dest = path.join(distDir, fileName)
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, dest)
        }
      }
    }
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue(), ortWasmPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  },
  build: {
    target: 'esnext',
    assetsInlineLimit: 4096
  }
})
