import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const proxyTarget = env.VITE_API_URL || 'http://localhost:5000'
  const revision = process.env.VERCEL_GIT_COMMIT_SHA || env.VITE_BUILD_REVISION || ''

  return {
    plugins: [react()],
    define: {
      __ERP_BUILD_REVISION__: JSON.stringify(/^[a-f0-9]{40}$/i.test(revision) ? revision : '')
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: proxyTarget,
          changeOrigin: true,
          secure: false
        }
      }
    }
  }
})
