import { createHash } from 'node:crypto'
import { prompts } from './prompts.mjs'

export const MODEL_TIMEOUT_MS = 3 * 60_000

const localAddress = /^(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/
const nonChat = /(?:^|[\/_-])(?:embed(?:dings?)?|rerank(?:er)?|whisper|tts|dall-e|image(?:gen)?|video|moderation|transcribe|sora|veo|realtime)(?:[\/_:.\d-]|$)/i
const clean = s => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160) : ''

export class GatewayError extends Error {}

function asChatModel(provider, model) {
  if (!model || typeof model.id !== 'string' || !model.id.startsWith(`${provider}/`)) return null
  const short = model.id.slice(provider.length + 1)
  if (!short || model.id.length > 512 || /[\x00-\x1f]/.test(short) || nonChat.test(short)) return null
  const { input, output } = model.modalities ?? {}
  if ([input, output].some(kinds => Array.isArray(kinds) && kinds.length && !kinds.includes('text'))) return null
  const levels = Array.isArray(model.reasoning_levels) ? model.reasoning_levels : []
  const effort = ['none', 'minimal', 'low'].find(l => levels.includes(l))
  return { id: model.id, name: clean(model.display_name) || short, effort }
}

function modelRank({ id, effort }) {
  const name = id.slice(id.indexOf('/') + 1)
  return (/(?:^|[\/_-])(nano|flash|lite|mini|haiku|small|turbo)(?:[\/_:.-]|$)/i.test(name) ? 0 : 2) + (effort && effort !== 'none' ? 1 : 0)
}

// Keep raw pins and account labels in the host only. The browser receives an opaque
// account id. Replacing a key invalidates the selection, even if the name stays the same.
export function catalogFrom(data) {
  if (!Array.isArray(data)) throw new GatewayError('网关返回的供应商目录格式异常。')
  const providers = new Map()
  const pins = new Map()
  for (const row of data) {
    const id = row?.provider
    if (typeof id !== 'string' || !id || /[\s/\x00-\x1f]/.test(id) || ['group', 'auto'].includes(id)) continue
    if (!providers.has(id)) providers.set(id, { id, name: clean(row.providerName) || id, accounts: [], reason: '已停用' })
    const provider = providers.get(id)
    if (row.on !== true || !row.id || row.pin !== `${id}/${row.id}`) continue
    const models = new Map()
    if (Array.isArray(row.models)) {
      for (const raw of row.models) {
        const model = asChatModel(id, raw)
        if (model) models.set(model.id, model)
      }
    }
    if (!models.size) {
      if (!provider.accounts.length) provider.reason = '暂无文本模型'
      continue
    }
    const account = createHash('sha256').update(row.pin).digest('hex').slice(0, 24)
    const hint = clean(row.label || row.id).slice(-4)
    const label = `${row.kind === 'key' ? '密钥' : '账号'} ${provider.accounts.length + 1} · …${hint}`
    const list = [...models.values()].sort((a, b) => modelRank(a) - modelRank(b) || a.id.localeCompare(b.id, 'en', { numeric: true }))
    provider.accounts.push({ id: account, label, models: list.map(({ id, name }) => ({ id, name })) })
    provider.reason = ''
    pins.set(account, { provider: id, pin: row.pin, models })
  }
  return {
    providers: [...providers.values()].sort((a, b) => Number(!!a.reason) - Number(!!b.reason) || a.name.localeCompare(b.name, 'zh')),
    lookup({ provider, account, model }) {
      const found = pins.get(account)
      if (!found || found.provider !== provider) return { error: '该供应商或账号已停用、移除或不可用，请重新选择。' }
      if (!found.models.has(model)) return { error: '所选模型已不可用，请重新选择。' }
      return { pin: found.pin, model: found.models.get(model) }
    },
  }
}

function failure(code) {
  if (code === 408 || code === 504) {
    return { status: 'timeout', note: `网关返回超时（HTTP ${code}），站点可能已处理并计费，本次不重发。` }
  }
  const reason = { 401: '认证失败', 402: '额度不足', 403: '无权调用', 429: '已被限流' }[code]
  return { status: 'failed', hold: !!reason, note: reason ? `${reason}（${code}），今天暂停该供应商。` : `请求失败（HTTP ${code}），本次不重发。` }
}

export function createGateway({ address = process.env.MAGPIE_ADDR || '127.0.0.1:3425',
  key = process.env.MAGPIE_GATEWAY_KEY || 'magpie', request = fetch } = {}) {
  const match = address.match(localAddress)
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new GatewayError('只支持本机 Magpie 网关，请检查 MAGPIE_ADDR。')
  const base = `http://${address}`
  const headers = { authorization: `Bearer ${key}`, 'user-agent': 'magpie-keepalive/0.1.0' }
  return {
    async catalog() {
      try {
        const res = await request(`${base}/v1/magpie/accounts?models=full`, {
          headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
        })
        if (!res.ok) {
          await res.body?.cancel()
          throw new GatewayError(`读取网关目录失败（HTTP ${res.status}），请检查本机网关权限。`)
        }
        return catalogFrom((await res.json()).data)
      } catch (error) {
        if (error instanceof GatewayError) throw error
        throw new GatewayError('无法读取供应商，请检查 Magpie 网关是否运行，再刷新列表。')
      }
    },
    async send({ match: { pin, model }, prompt }) {
      const body = { model: model.id, messages: [{ role: 'user', content: prompts[prompt] }], stream: false, max_tokens: 48 }
      if (model.effort) body.reasoning_effort = model.effort
      const signal = AbortSignal.timeout(MODEL_TIMEOUT_MS)
      try {
        const response = await request(`${base}/v1/chat/completions`, {
          method: 'POST', redirect: 'error', signal,
          headers: { ...headers, 'content-type': 'application/json', 'x-magpie-account': encodeURIComponent(pin) },
          body: JSON.stringify(body),
        })
        if (!response.ok) {
          await response.body?.cancel()
          return failure(response.status)
        }
        const reply = await response.json()
        const choice = reply?.choices?.[0]
        if (reply?.error || !choice?.message || ['error', 'content_filter'].includes(choice.finish_reason)) {
          return { status: 'failed', note: '网关没有返回有效的对话结果。' }
        }
        if (!String(choice.message.content ?? '').trim()) {
          return { status: 'unknown', note: '网关已响应，但没有返回正文，可能已计费。' }
        }
        return { status: 'ok', note: '收到模型回复' }
      } catch (error) {
        if (signal.aborted || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') {
          return { status: 'timeout', note: '等待模型回复超时，站点可能已处理并计费，本次不重发。' }
        }
        const reason = error instanceof SyntaxError ? '无法解析网关响应' : '与网关的连接异常'
        return { status: 'unknown', note: `${reason}，可能已计费，本次不重发。` }
      }
    },
  }
}
