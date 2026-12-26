import { describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createGateway, catalogFrom, GatewayError } from '../lib/gateway.mjs'
import { initialState, InputError } from '../lib/schedule.mjs'
import { createRuntime, Conflict } from '../lib/runtime.mjs'
import { openStore } from '../lib/store.mjs'
import { startService } from '../lib/service.mjs'

const model = { id: 'local/gen-mini', display_name: 'mini', reasoning_levels: ['low', 'high'], modalities: { output: ['text'] } }
const example = { provider: 'local', providerName: '模拟站', id: 'alpha', pin: 'local/alpha', on: true, kind: 'key', label: 'test-only-0099', models: [model] }
const data = [example, { ...example, id: 'beta', pin: 'local/beta', models: [{ id: 'local/second' }] }]
const current = catalogFrom(data)
const target = { provider: 'local', account: current.providers[0].accounts[0].id, model: model.id }
const config = { ...initialState().config, targets: [target], enabled: true, min: 1, max: 1, start: '09:00', end: '09:01', lunch: null }
const eight = new Date(2026, 11, 14, 8)
const nine = new Date(2026, 11, 14, 9)

// All gateways in these tests are injected fakes. The only listening port is the
// plugin's own loopback server in the final test, on a temporary, OS-assigned port.
function fixtureDir() {
  const root = resolve('.localtest')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'test-'))
  return {
    dir,
    dispose() {
      const folder = join(dir, 'plugin-data', 'magpie-keepalive')
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        const file = join(folder, `state.sqlite${suffix}`)
        if (existsSync(file)) unlinkSync(file)
      }
      rmdirSync(folder)
      rmdirSync(join(dir, 'plugin-data'))
      rmdirSync(dir)
    },
  }
}

function fakeRuntime(extra = {}) {
  const state = initialState()
  const sent = []
  let now = eight
  const gateway = {
    catalog: async () => current,
    send: async task => { sent.push(task); return { status: 'ok', note: '测试回复' } },
    ...extra,
  }
  const store = { update: fn => fn(state) }
  const options = { store, gateway, clock: () => now }
  const runtime = createRuntime(options)
  return { state, sent, runtime, options, setTime: date => { now = date } }
}

describe('供应商和请求', () => {
  test('只接受本地网关，过滤停用账号、非文本模型和路由组，不向页面返回原始账号', () => {
    expect(() => createGateway({ address: 'example.invalid:3425' })).toThrow(GatewayError)
    expect(() => createGateway({ address: '127.0.0.1:3425/elsewhere' })).toThrow(GatewayError)
    const off = { ...example, id: 'off', pin: 'local/off', on: false }
    const c = catalogFrom([off, { ...example, models: [model, { id: 'local/text-embedding-3' }, { id: 'local/m', modalities: { output: ['image'] } }, { id: 'other/text' }] }, { ...example, provider: 'group' }])
    expect(c.providers).toHaveLength(1)
    expect(c.providers[0].accounts).toHaveLength(1)
    expect(c.providers[0].accounts[0].models.map(m => m.id)).toEqual([model.id])
    expect(JSON.stringify(c)).not.toContain('alpha')
    expect(JSON.stringify(c)).not.toContain(example.label)
    expect(c.lookup({ ...target, model: 'local/not-there' }).error).toBeTruthy()
    expect(catalogFrom([off]).lookup(target).error).toBeTruthy()
    expect(current.lookup({ ...target, account: current.providers[0].accounts[1].id }).error).toBeTruthy()
  })

  test('对话请求锁定账号和模型，单轮、限定输出、无工具、无重定向、无外部请求', async () => {
    const requests = []
    const gateway = createGateway({ address: '127.0.0.1:35321', key: 'mock', request: async (url, opts) => {
      requests.push({ url, ...opts })
      if (url.endsWith('models=full')) return Response.json({ data })
      return Response.json({ choices: [{ message: { content: 'local' } }] })
    } })
    const match = (await gateway.catalog()).lookup(target)
    expect((await gateway.send({ match, prompt: 0 })).status).toBe('ok')
    expect(requests).toHaveLength(2)
    expect(requests[0].url).toBe('http://127.0.0.1:35321/v1/magpie/accounts?models=full')
    expect(requests[1].url).toBe('http://127.0.0.1:35321/v1/chat/completions')
    expect(requests[1].redirect).toBe('error')
    expect(requests[1].headers['x-magpie-account']).toBe('local%2Falpha')
    const body = JSON.parse(requests[1].body)
    expect(body.model).toBe(model.id)
    expect(body.reasoning_effort).toBe('low')
    expect(body.tools).toBeUndefined()
    expect(body.max_tokens).toBe(48)
    expect(body.messages).toHaveLength(1)
    expect(body.messages[0].role).toBe('user')
  })

  test('限流和认证失败触发当天暂停，网络异常保留未知状态，不泄露原始响应或重试', async () => {
    for (const code of [401, 402, 403, 429, 503, 200, 0]) {
      let count = 0
      const gateway = createGateway({ address: '127.0.0.1:3425', request: async () => {
        count++
        if (code === 0) throw new Error('private text')
        return Response.json({ error: 'private text' }, { status: code })
      } })
      const result = await gateway.send({ match: current.lookup(target), prompt: 1 })
      expect(result.status).toBe(code ? 'failed' : 'unknown')
      expect(!!result.hold).toBe([401, 402, 403, 429].includes(code))
      expect(result.note).not.toContain('private text')
      expect(count).toBe(1)
    }
  })

  test('查目录仍限 10 秒，对话可等 3 分钟，读取正文时超时也只请求一次', async () => {
    const timeout = spyOn(AbortSignal, 'timeout')
    const controller = new AbortController()
    let calls = 0
    const gateway = createGateway({ address: '127.0.0.1:3425', request: async (url, { signal }) => {
      if (url.endsWith('models=full')) return Response.json({ data })
      calls++
      return { ok: true, json: async () => {
        controller.abort()
        signal.throwIfAborted()
      } }
    } })
    try {
      const match = (await gateway.catalog()).lookup(target)
      timeout.mockReturnValueOnce(controller.signal)
      const result = await gateway.send({ match, prompt: 0 })
      expect(timeout.mock.calls).toEqual([[10_000], [180_000]])
      expect(result.status).toBe('timeout')
      expect(result.note).toContain('可能已处理并计费')
      expect(result.hold).toBeFalsy()
      expect(calls).toBe(1)
    } finally { timeout.mockRestore() }
  })

  test('网关超时与响应格式异常可区分，均不记录原始错误', async () => {
    for (const code of [408, 504, 200]) {
      const gateway = createGateway({ address: '127.0.0.1:3425', request: async () => new Response('private text', { status: code }) })
      const result = await gateway.send({ match: current.lookup(target), prompt: 1 })
      expect(result.status).toBe(code === 200 ? 'unknown' : 'timeout')
      expect(result.note).toContain(code === 200 ? '无法解析' : 'HTTP ' + code)
      expect(result.note).not.toContain('private text')
    }
  })
})

describe('后台执行和持久化', () => {
  test('模型耗时 1 分 58 秒时仍显示请求中，另一家可以按计划执行，两家均只发一次', async () => {
    const other = { ...target, provider: 'other', model: 'other/mini' }
    const started = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const calls = []
    const { runtime, setTime } = fakeRuntime({
      catalog: async () => ({ lookup: t => t }),
      send: async ({ match }) => {
        calls.push(match.provider)
        if (match.provider === target.provider) {
          started.resolve()
          await reply.promise
        }
        return { status: 'ok', note: '收到模型回复' }
      },
    })
    await runtime.configure({ config: { ...config, targets: [target, other] }, revision: 0 })
    setTime(nine)
    const tick = runtime.tick()
    await started.promise
    setTime(new Date(nine.getTime() + 29_000))
    await runtime.tick()
    expect(calls).toEqual(['local'])
    setTime(new Date(nine.getTime() + 30_000))
    await runtime.tick()
    setTime(new Date(nine.getTime() + 118_000))
    const [fast, slow] = runtime.status().events
    expect(fast).toMatchObject({ provider: 'other', status: 'ok' })
    expect(slow).toMatchObject({ provider: 'local', at: nine.getTime(), status: 'sending' })
    reply.resolve()
    await tick
    await runtime.tick()
    expect(runtime.status().events[1]).toMatchObject({ status: 'ok', duration: 118_000 })
    expect(calls).toEqual(['local', 'other'])
  })

  test('启用前不发请求，过期的编辑、伪造模型均无法保存', async () => {
    const { runtime, sent } = fakeRuntime()
    await runtime.tick()
    await runtime.configure({ config, revision: 0 })
    await expect(runtime.configure({ config, revision: 0 })).rejects.toThrow(Conflict)
    await expect(runtime.configure({ config: { ...config, targets: [{ ...target, model: 'local/not-listed' }] }, revision: 1 })).rejects.toThrow(InputError)
    await runtime.tick()
    expect(sent).toHaveLength(0)
  })

  test('暂停不依赖网关，异步读取目录期间暂停仍能阻止请求', async () => {
    const { runtime, sent, setTime, options } = fakeRuntime()
    await runtime.configure({ config, revision: 0 })
    setTime(nine)
    let release
    options.gateway.catalog = () => new Promise(resolve => { release = resolve })
    const tick = runtime.tick()
    runtime.pause()
    release(current)
    await tick
    expect(sent).toHaveLength(0)
    expect(runtime.status().config.enabled).toBe(false)
  })

  test('发送前重查账号，网关离线、账号停用或查询跨出工作时段都跳过', async () => {
    for (const type of ['off', 'offline', 'late']) {
      const { runtime, sent, options, setTime } = fakeRuntime()
      await runtime.configure({ config, revision: 0 })
      setTime(nine)
      options.gateway.catalog = async () => {
        if (type === 'off') return catalogFrom([{ ...example, on: false }])
        if (type === 'offline') throw new GatewayError('网关未运行')
        setTime(new Date(nine.getTime() + 60_000))
        return current
      }
      await runtime.tick()
      expect(sent).toHaveLength(0)
      expect(runtime.status().events[0].status).toBe('skipped')
    }
  })

  test('两个宿主并发轮询，同一时刻只发一次，重开数据库后不重发', async () => {
    const testDir = fixtureDir()
    const { options, setTime, sent } = fakeRuntime()
    const stores = [openStore(testDir.dir), openStore(testDir.dir)]
    try {
      const [a, b] = stores.map(store => createRuntime({ ...options, store }))
      const plan = await a.configure({ config, revision: 0 })
      expect(plan.plans[0].pending).toEqual(['09:00'])
      expect(b.status().plans).toEqual(plan.plans)
      setTime(nine)
      await Promise.all([a.tick(), a.tick(), b.tick()])
      for (const s of stores.splice(0)) s.close()
      stores.push(openStore(testDir.dir))
      const restarted = createRuntime({ ...options, store: stores[0] })
      await restarted.tick()
      expect(sent).toHaveLength(1)
      expect(restarted.status().events).toHaveLength(1)
      expect(restarted.status().events[0].status).toBe('ok')
      expect(restarted.status().plans[0].pending).toHaveLength(0)
    } finally {
      for (const s of stores) s.close()
      testDir.dispose()
    }
  })

  test('本机服务可在沙箱页面读取和保存，只接受带本次页面标识的请求', async () => {
    const testDir = fixtureDir()
    const { options, sent } = fakeRuntime()
    const service = startService({ directory: testDir.dir, port: 0, gateway: options.gateway, clock: options.clock })
    try {
      const base = `http://127.0.0.1:${service.port}/`
      const page = await fetch(base)
      const html = await page.text()
      expect(page.headers.has('access-control-allow-origin')).toBe(false)
      expect(html).toContain('公益站保活')
      const token = html.match(/name="service-token" content="([a-f0-9]+)"/)[1]
      const headers = { origin: 'null', 'content-type': 'application/json', 'x-keepalive-token': token }
      const request = (path, body = {}, h = headers) => fetch(base + 'api/' + path, { method: 'POST', headers: h, body: JSON.stringify(body) })
      expect((await request('status', {}, {})).status).toBe(403)
      expect((await request('pause', {}, { ...headers, origin: 'https://example.invalid' })).status).toBe(403)
      const catalog = await request('catalog')
      expect(catalog.headers.get('access-control-allow-origin')).toBe('null')
      expect((await catalog.json()).providers[0].name).toBe('模拟站')
      expect((await request('config', { revision: 0, config })).status).toBe(200)
      expect((await (await request('pause')).json()).config.enabled).toBe(false)
      expect(sent).toHaveLength(0)
    } finally {
      await service.stop()
      testDir.dispose()
    }
  })
})
