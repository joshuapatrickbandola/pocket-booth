// Pocket Booth API: temporary photo storage in R2. Photos live for TTL_MS, then 404.
// POST /api/upload            multipart: strip (png), meta (json), live0..liveN (jpg) -> {id}
// GET  /api/photo/:id/:name   serves a stored file (until it expires)
// GET  /p/:id                 viewer page (static viewer.html)
const TTL_MS = 10 * 60 * 1000;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_FILES = 12;
const MAX_BODY = 24 * 1024 * 1024;
const NAME_OK = /^(strip\.png|meta\.json|live\d\.jpg)$/;

const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {'content-type': 'application/json'}});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    // www.pocketbooth.space -> pocketbooth.space (one address for QR codes and caching)
    if (url.hostname === 'www.pocketbooth.space') { url.hostname = 'pocketbooth.space'; return Response.redirect(url.toString(), 301); }

    if (path === '/api/upload' && req.method === 'POST') {
      // 1. refuse oversized bodies before reading them (a real session is well under 2 MB)
      if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return json({error: 'too large'}, 413);
      // 2. rate limit per client IP (see "ratelimits" in wrangler.jsonc). Only the booth device uploads, so a normal session never gets near this.
      if (env.UPLOAD_LIMITER) {
        const {success} = await env.UPLOAD_LIMITER.limit({key: req.headers.get('cf-connecting-ip') || 'unknown'});
        if (!success) return json({error: 'too many uploads, slow down'}, 429);
      }
      let form;
      try { form = await req.formData(); } catch (e) { return json({error: 'bad form'}, 400); }
      const entries = [...form.entries()].filter(([, v]) => typeof v !== 'string');
      if (!entries.length || entries.length > MAX_FILES) return json({error: 'bad file count'}, 400);
      const bytes = crypto.getRandomValues(new Uint8Array(9));
      const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
      const created = String(Date.now());
      for (const [name, file] of entries) {
        if (!NAME_OK.test(name) || file.size > MAX_FILE) return json({error: 'bad file ' + name}, 400);
      }
      const meta = form.get('meta');
      await Promise.all([
        ...entries.map(([name, file]) => env.PHOTOS.put(id + '/' + name, file.stream(), {httpMetadata: {contentType: file.type}, customMetadata: {created}})),
        env.PHOTOS.put(id + '/meta.json', typeof meta === 'string' ? meta.slice(0, 4000) : '{}', {httpMetadata: {contentType: 'application/json'}, customMetadata: {created}}),
      ]);
      return json({id});
    }

    const m = path.match(/^\/api\/photo\/([\w-]{12})\/([\w.]+)$/);
    if (m && req.method === 'GET') {
      if (!NAME_OK.test(m[2])) return new Response('Not found', {status: 404});
      const obj = await env.PHOTOS.get(m[1] + '/' + m[2]);
      if (!obj) return new Response('Not found', {status: 404});
      if (Date.now() - Number(obj.customMetadata && obj.customMetadata.created || 0) > TTL_MS) {
        await env.PHOTOS.delete(m[1] + '/' + m[2]);
        return new Response('Expired', {status: 410});
      }
      // x-expires-in: milliseconds left, by the server's clock (the viewer's countdown must not depend on the visitor's phone clock)
      const left = Math.max(0, TTL_MS - (Date.now() - Number(obj.customMetadata && obj.customMetadata.created || 0)));
      return new Response(obj.body, {headers: {'content-type': obj.httpMetadata.contentType || 'application/octet-stream', 'cache-control': 'private, no-store', 'x-expires-in': String(left)}});
    }

    const v = path.match(/^\/p\/([\w-]{12})$/);
    if (v) return env.ASSETS.fetch(new Request(new URL('/viewer', url), req));

    return env.ASSETS.fetch(req);
  },

  // Cron (see wrangler.jsonc): delete expired photos so the bucket stays empty.
  async scheduled(event, env) {
    let cursor;
    do {
      const list = await env.PHOTOS.list({cursor, include: ['customMetadata']});
      const dead = list.objects.filter(o => Date.now() - Number(o.customMetadata && o.customMetadata.created || 0) > TTL_MS).map(o => o.key);
      if (dead.length) await env.PHOTOS.delete(dead);
      cursor = list.truncated ? list.cursor : undefined;
    } while (cursor);
  },
};
