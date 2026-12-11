// Vite replaces the marker with the public shell manifest on every build.
const shell = /* OFFLINE_SHELL */ null
const prefix = 'homeworkbook-offline-shell-'
const cacheName = prefix + shell.version
const index = '/'
const assets = new Set(shell.assets)

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName)
    try {
      await cache.addAll(shell.assets.map(path => new Request(path, {
        cache: 'reload', credentials: 'omit', redirect: 'error',
      })))
    } catch (error) {
      await caches.delete(cacheName)
      throw error
    }
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key)
    }
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.search) return
  if (request.mode === 'navigate') {
    if (url.pathname !== index && url.pathname !== '/index.html') return
    event.respondWith(fetch(request).catch(async () => {
      const cached = await (await caches.open(cacheName)).match(index)
      return cached || Response.error()
    }))
    return
  }
  if (!assets.has(url.pathname)) return
  event.respondWith((async () => {
    const cache = await caches.open(cacheName)
    if (url.pathname.startsWith('/assets/')) return await cache.match(url.pathname) || fetch(request)
    return fetch(request).catch(async () => await cache.match(url.pathname) || Response.error())
  })())
})
