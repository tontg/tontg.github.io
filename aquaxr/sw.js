const prefix = 'nevada-aquarium:' + self.registration.scope + ':';
const version = prefix + '244a7b0caf761bf9';
const assets = ["about.html","art/bowl-underwater.webp","assets/about-B5w3SDC_.js","assets/bricolage-grotesque-latin-wght-normal-CSj8YlpE.woff2","assets/dm-sans-latin-wght-normal-Xz1IZZA0.woff2","assets/index-CJD4V-6B.js","assets/iphone-BnLZePsI.css","assets/iphone-DkKjFMcu.js","assets/layout-DhSRoHch.css","assets/layout-bB3C7KHK.js","assets/three-CkhUyKbs.js","favicon.ico","icons/apple-touch.png","icons/icon-192.png","icons/icon-512.png","icons/mark.svg","icons/maskable-512.png","index.html","licenses/project.txt","licenses/third-party.txt","manifest.en.webmanifest","manifest.webmanifest","marker/nevada-A4.pdf","marker/nevada.mind","marker/nevada.png","marker/tracking.html","profiles/nevada.json","vendor/mind-ar-1.2.5/LICENSE","vendor/mind-ar-1.2.5/NOTICES.txt","vendor/mind-ar-1.2.5/controller-mGt1s8dJ.js","vendor/mind-ar-1.2.5/mindar-image.prod.js","vendor/mind-ar-1.2.5/package.json","vendor/mind-ar-1.2.5/ui-fBadYuor.js"];
const resolve = path => new URL(path, self.registration.scope).href;
const known = new Set(assets.map(resolve));
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const cache = await caches.open(version);
    await cache.addAll(assets.map(path=>new Request(resolve(path), {cache:'reload'})));
  })());
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    for (const name of await caches.keys()) {
      if (name.startsWith(prefix) && name !== version) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch',event=>{
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  url.search = ''; url.hash = '';
  const key = url.href === self.registration.scope ? resolve('index.html') : url.href;
  if (!known.has(key)) return;
  event.respondWith((async()=>{
    const cache = await caches.open(version);
    return (await cache.match(key)) || fetch(event.request);
  })());
});
