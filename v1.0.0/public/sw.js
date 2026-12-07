const CACHE_NAME = 'offline-idphoto-v1.1.0';

const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      console.log('[Service Worker] Pre-caching offline assets');
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((name) => {
          if (name !== CACHE_NAME) {
            console.log('[Service Worker] Deleting old cache:', name);
            return caches.delete(name);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  
  // 只缓存 GET 请求
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const isHeavyImmutableAsset = /\.(onnx|wasm|tflite|binarypb|data)$/i.test(url.pathname);

  // 对不可变的重型模型与 Wasm 资产采用 Cache-First，避免命中缓存后仍后台重复下载数十 MB 流量
  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      if (cachedResponse) {
        if (isHeavyImmutableAsset) {
          return cachedResponse;
        }
        // 普通静态资源采用 Stale-While-Revalidate 异步更新缓存
        fetch(request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(request, networkResponse);
            });
          }
        }).catch(() => {/* 离线静默处理 */});
        return cachedResponse;
      }

      // 未命中缓存时发起网络请求并存入缓存
      return fetch(request).then((networkResponse) => {
        if (!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic') {
          return networkResponse;
        }

        const responseToCache = networkResponse.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(request, responseToCache);
        });

        return networkResponse;
      }).catch((err) => {
        // 断网且无缓存时针对导航请求兜底返回根页面
        if (request.mode === 'navigate') {
          return caches.match('/index.html');
        }
        throw err;
      });
    })
  );
});
