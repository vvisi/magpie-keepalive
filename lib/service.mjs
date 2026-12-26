import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { openStore } from './store.mjs'
import { createGateway, GatewayError } from './gateway.mjs'
import { InputError } from './schedule.mjs'
import { createRuntime, Conflict } from './runtime.mjs'

const asset = name => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8')
const secret = () => randomBytes(24).toString('hex')

export function createHandler(runtime, port) {
  const token = secret()
  const nonce = secret()
  const host = `127.0.0.1:${port}`
  const origin = `http://${host}`
  const page = asset('index.html')
    .replaceAll('@@NONCE@@', nonce).replace('@@TOKEN@@', token)
    .replace('/* STYLES */', () => asset('style.css'))
    .replace('/* APP */', () => asset('app.js'))
  const baseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
  const handlers = new Map([
    ['/api/status', () => runtime.status()],
    ['/api/catalog', () => runtime.catalog()],
    ['/api/config', input => runtime.configure(input)],
    ['/api/pause', () => runtime.pause()],
  ])

  return async function handle(req) {
    const { pathname } = new URL(req.url)
    const source = req.headers.get('origin')
    if (req.headers.get('host') !== host || (source && source !== 'null' && source !== origin)) return new Response(null, { status: 403 })
    if (pathname === '/' && req.method === 'GET') {
      return new Response(page, { headers: {
        ...baseHeaders, 'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self' ${origin}; base-uri 'none'; form-action 'none'`,
      } })
    }
    if (!handlers.has(pathname)) return new Response(null, { status: 404 })
    // Magpie's sandboxed iframe has an opaque Origin. The page HTML never has
    // CORS headers; only calls with the per-process in-page token can read/write.
    const headers = { ...baseHeaders, vary: 'Origin' }
    if (source === 'null') headers['access-control-allow-origin'] = 'null'
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
      ...headers, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, x-keepalive-token', 'access-control-max-age': '300',
    } })
    const json = (data, status = 200) => Response.json(data, { status, headers })
    if (req.method !== 'POST' || req.headers.get('x-keepalive-token') !== token) return json({ error: '插件已重新启动，请刷新页面。' }, 403)
    if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ error: '需要 JSON 请求。' }, 415)
    let input
    try { input = await req.json() } catch { return json({ error: '无法读取设置。' }, 400) }
    try {
      return json(await handlers.get(pathname)(input))
    } catch (error) {
      if (error instanceof InputError) return json({ error: error.message }, 400)
      if (error instanceof Conflict) return json({ error: error.message }, 409)
      if (error instanceof GatewayError) return json({ error: error.message }, 502)
      return json({ error: '保活服务处理失败，请检查本机数据文件是否可写。' }, 500)
    }
  }
}

export function startService({ directory, port, gateway = createGateway(), clock }) {
  let handler
  const server = Bun.serve({
    hostname: '127.0.0.1', port, maxRequestBodySize: 96 * 1024, development: false,
    fetch: request => handler(request),
    error: () => new Response(null, { status: 500 }),
  })
  let store, runtime
  try {
    store = openStore(directory)
    runtime = createRuntime({ store, gateway, clock })
    handler = createHandler(runtime, server.port)
  } catch (error) {
    server.stop(true)
    store?.close()
    throw error
  }
  const running = new Set()
  let closed = false
  const tick = () => {
    if (closed) return
    const job = runtime.tick().catch(() => console.error('[公益站保活] 调度失败，请检查本地数据目录。'))
      .finally(() => running.delete(job))
    running.add(job)
  }
  // A short-lived CLI plugin inspection should not start background work.
  const timer = setInterval(tick, 10_000)
  timer.unref?.()
  return {
    port: server.port,
    async stop() {
      if (closed) return
      closed = true
      clearInterval(timer)
      runtime.stop()
      await server.stop(true)
      await Promise.all(running)
      store.close()
    },
  }
}
