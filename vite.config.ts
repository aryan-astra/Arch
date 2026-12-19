import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react-swc'
import { VitePWA } from 'vite-plugin-pwa'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // P0: ARCH_DEV_API_COOKIES is ONLY honored in development. Never inject
  // hardcoded cookies into production builds even if the env var leaks in.
  const isDev = mode === 'development'
  const devProxyCookies = isDev ? (env.ARCH_DEV_API_COOKIES?.trim() ?? '') : ''

  return {
  optimizeDeps: {
    // Some environments export NODE_ENV=production globally; force dev React runtime during Vite dev.
    esbuildOptions: {
      define: {
        'process.env.NODE_ENV': '"development"',
      },
    },
  },
  server: {
    host: true,
    proxy: {
      // Auth + proxy requests go to the Express backend on :3001
      '/auth': { target: 'http://localhost:3001', changeOrigin: false },
      '/proxy': { target: 'http://localhost:3001', changeOrigin: false },
      '/portal': { target: 'http://localhost:3001', changeOrigin: false },
      // Local Arch API (community/resources/analytics/reputation/admin).
      // Production is same-origin with the backend; these dev-only entries
      // mirror that routing. Listed explicitly (not bare '/api') so the
      // legacy SRM fallback proxy below keeps working.
      '/api/community': { target: 'http://localhost:3001', changeOrigin: false },
      '/api/resources': { target: 'http://localhost:3001', changeOrigin: false },
      '/api/analytics': { target: 'http://localhost:3001', changeOrigin: false },
      '/api/reputation': { target: 'http://localhost:3001', changeOrigin: false },
      '/api/admin': { target: 'http://localhost:3001', changeOrigin: false },
      // Legacy /api/* kept for fallback (hardcoded cookies)
      '/api': {
        target: 'https://academia.srmist.edu.in/srm_university/academia-academic-services',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            if (devProxyCookies) {
              proxyReq.setHeader('Cookie', devProxyCookies)
            }
            proxyReq.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36')
            proxyReq.setHeader('Referer', 'https://academia.srmist.edu.in/')
          })
        },
        secure: false,
      },
      '/photo': {
        target: 'https://creatorexport.zoho.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/photo/, ''),
        secure: false,
      },
    },
  },
  build: {
    target: 'es2020',
    cssCodeSplit: true,
    chunkSizeWarningLimit: 650,
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        id: '/',
        name: 'Arch',
        short_name: 'Arch',
        description:
          'Arch is a compact mobile-first student portal focused on instant loads, trusted-device resume, and installable offline access.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#000000',
        theme_color: '#000000',
        icons: [
          {
            src: 'pwa-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'pwa-512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: 'pwa-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: 'apple-touch-icon.png',
            sizes: '180x180',
            type: 'image/png',
          },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        // Only install the app shell, compiled assets and favicon. Manifest icons are added automatically.
        globPatterns: ['index.html', '*.js', 'assets/**/*', 'favicon.svg'],
        runtimeCaching: [
          {
            urlPattern: ({ request, url, sameOrigin }) => sameOrigin && request.destination === 'document' && url.pathname === '/',
            handler: 'NetworkFirst',
            options: {
              cacheName: 'documents',
              networkTimeoutSeconds: 3,
            },
          },
          {
            urlPattern: ({ request }) =>
              request.destination === 'script' ||
              request.destination === 'style' ||
              request.destination === 'worker',
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'assets',
            },
          },
          {
            urlPattern: ({ request, url, sameOrigin }) => sameOrigin
              && url.pathname.startsWith('/assets/') && ['image', 'font'].includes(request.destination),
            handler: 'CacheFirst',
            options: {
              cacheName: 'media',
              expiration: {
                maxEntries: 32,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
            },
          },
        ],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  }
})
