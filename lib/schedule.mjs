import { randomInt, randomUUID } from 'node:crypto'
import { MODEL_TIMEOUT_MS } from './gateway.mjs'
import { nextPrompt } from './prompts.mjs'

export const GAP = 15
const LATE = 2 // Ignore missed slots after two minutes, including laptop sleep.
const SLOW_REQUEST_MS = 30_000
// Allow the sender time to persist its result before recovering an abandoned request.
const STALE_AFTER_MS = MODEL_TIMEOUT_MS + 60_000
const pad = n => String(n).padStart(2, '0')
export const dateOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
export const minuteOf = d => d.getHours() * 60 + d.getMinutes()
export const timeOf = n => `${pad(Math.floor(n / 60))}:${pad(n % 60)}`
const minutes = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))

export function initialState() {
  return {
    version: 1, revision: 0, day: null, events: [], recent: [],
    config: {
      enabled: false, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00',
      lunch: ['12:00', '13:30'], min: 2, max: 4, targets: [],
    },
  }
}

export class InputError extends Error {}

function check(condition, message) {
  if (!condition) throw new InputError(message)
}

export function validateConfig(raw) {
  const { enabled, days, start, end, lunch, min, max, targets } = raw ?? {}
  const validTime = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)
  check(typeof enabled === 'boolean', '请指定是否启用。')
  check(Array.isArray(days) && days.length && days.length <= 7 && days.every(n => Number.isInteger(n) && n >= 1 && n <= 7), '请至少选择一天。')
  check(validTime(start) && validTime(end) && start < end, '下班时间应晚于上班时间。')
  check(lunch === null || (Array.isArray(lunch) && lunch.length === 2 && lunch.every(validTime) &&
    start < lunch[0] && lunch[0] < lunch[1] && lunch[1] < end), '午休应在工作时段内，且结束时间晚于开始时间。')
  check(Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max >= min && max <= 8, '每天每家可设 1～8 次，最少次数不能超过最多次数。')
  check(Array.isArray(targets) && targets.length <= 64 && (!enabled || targets.length), '启用前请选择 1～64 家供应商。')
  const ids = new Set()
  const selected = targets.map(t => {
    const { provider, account, model } = t ?? {}
    check(typeof provider === 'string' && provider.length > 0 && provider.length <= 200 && !/[\s/\x00-\x1f]/.test(provider) &&
      typeof account === 'string' && /^[a-f0-9]{24}$/.test(account) && typeof model === 'string' &&
      model.length > provider.length + 1 && model.length <= 512 && model.startsWith(`${provider}/`) && !/[\x00-\x1f]/.test(model), '请重新选择供应商、账号和模型。')
    check(!ids.has(provider), '每家供应商只能选择一次。')
    ids.add(provider)
    return { provider, account, model }
  })
  const config = { enabled, days: [...new Set(days)].sort(), start, end, lunch, min, max, targets: selected }
  check(capacity(workMinutes(config)) >= max, `工作时段过短，无法保证同一家至少间隔 ${GAP} 分钟。请降低次数或延长时段。`)
  return config
}

export function workMinutes(c, from = 0) {
  const slots = []
  for (let n = Math.max(minutes(c.start), from); n < minutes(c.end); n++) {
    if (!c.lunch || n < minutes(c.lunch[0]) || n >= minutes(c.lunch[1])) slots.push(n)
  }
  return slots
}

function capacity(slots) {
  return Math.ceil(slots.length / GAP)
}

// Reserve the gaps first, then draw once in each equal slice of the remaining time.
// A lunch break can only widen the distance between two selected minutes.
export function drawSlots(slots, requested, random = randomInt) {
  const n = Math.min(capacity(slots), requested)
  const width = slots.length - (n - 1) * (GAP - 1)
  return Array.from({ length: n }, (_, i) => {
    const start = Math.floor(i * width / n)
    const end = Math.floor((i + 1) * width / n)
    return slots[start + random(end - start) + i * (GAP - 1)]
  })
}

function isWorkday(c, now) {
  return c.enabled && c.days.includes(now.getDay() || 7)
}

function duringWork(c, now) {
  const time = timeOf(minuteOf(now))
  return isWorkday(c, now) && time >= c.start && time < c.end &&
    (!c.lunch || time < c.lunch[0] || time >= c.lunch[1])
}

function log(state, event) {
  state.events.unshift(event)
  if (state.events.length > 200) state.events.pop()
}

// Persist per-provider budgets even when the user pauses, removes or changes a model.
export function maintain(state, now, previous = null, random = randomInt) {
  const date = dateOf(now)
  const c = state.config
  const current = minuteOf(now)
  for (const e of state.events) {
    if (e.status === 'sending' && now.getTime() - e.at > STALE_AFTER_MS) {
      e.status = 'unknown'
      e.note = '未收到结果，可能已计费，本次不重发。'
    }
  }
  if (state.day?.date > date) return // Local clock moved backwards.
  if (state.day?.date !== date) state.day = { date, plans: [] }
  const plans = state.day.plans
  const active = isWorkday(c, now)
  const changedHours = previous && ['start', 'end', 'lunch'].some(k => String(previous[k]) !== String(c[k]))
  for (const p of plans) {
    if (!active || !c.targets.some(t => t.provider === p.provider)) p.pending = []
  }
  if (!active) return
  for (const target of c.targets) {
    let p = plans.find(p => p.provider === target.provider)
    const newTarget = previous && !previous.targets.some(t => t.provider === target.provider)
    const resumed = previous && !isWorkday(previous, now)
    const newCount = !p || p.goal < c.min || p.goal > c.max ||
      (previous && (previous.min !== c.min || previous.max !== c.max))
    if (!p) {
      p = { provider: target.provider, used: 0, lastAt: null, pending: [], hold: '' }
      plans.push(p)
    }
    if (newCount) p.goal = c.min + random(c.max - c.min + 1)
    if (p.hold) continue
    if (newCount || changedHours || resumed || newTarget) {
      const from = Math.max(current + 1, p.lastAt ? minuteOf(new Date(p.lastAt)) + GAP : 0)
      p.pending = drawSlots(workMinutes(c, from), Math.max(0, p.goal - p.used), random)
    }
    while (p.pending.length && p.pending[0] <= current &&
      (current - p.pending[0] >= LATE || !duringWork(c, now))) {
      const slot = p.pending.shift()
      p.used++
      log(state, { at: now.getTime(), slot, ...publicTarget(target), status: 'skipped', note: '已错过执行时间或间隔不足，跳过本次。' })
    }
  }
}

function publicTarget({ provider, model }) {
  return { provider, model }
}

export function due(state, now) {
  if (state.day?.date !== dateOf(now) || !duringWork(state.config, now)) return null
  // Keep normal calls serial. One slow site may keep waiting while another starts.
  // This is checked again inside reserve's transaction, even across plugin hosts.
  const sending = state.events.filter(e => e.status === 'sending')
  if (sending.length >= 2 || sending.some(e => now.getTime() - e.at < SLOW_REQUEST_MS)) return null
  const minute = minuteOf(now)
  return state.day.plans.find(p => !p.hold && p.used < p.goal && p.pending[0] <= minute && minute - p.pending[0] < LATE &&
    !sending.some(e => e.provider === p.provider) &&
    (!p.lastAt || now.getTime() - p.lastAt >= GAP * 60_000)) ?? null
}

// Called inside a synchronous transaction immediately before the request, after catalog I/O.
export function reserve(state, now, lookup) {
  maintain(state, now)
  const p = due(state, now)
  if (!p) return null
  const target = state.config.targets.find(t => t.provider === p.provider)
  if (!target) return null
  const match = lookup(target)
  const event = { id: randomUUID(), at: now.getTime(), slot: p.pending.shift(), ...publicTarget(target) }
  p.used++
  if (match.error) {
    log(state, { ...event, status: 'skipped', note: match.error })
    return null
  }
  p.lastAt = now.getTime()
  event.prompt = nextPrompt(state.recent)
  log(state, { ...event, status: 'sending', note: `等待模型回复，最长 ${MODEL_TIMEOUT_MS / 60_000} 分钟。` })
  return { id: event.id, prompt: event.prompt, match }
}

export function finish(state, id, result, now) {
  const event = state.events.find(e => e.id === id)
  if (!event) return
  event.status = result.status
  event.note = result.note
  event.duration = Math.max(0, now.getTime() - event.at)
  if (result.hold && state.day?.date === dateOf(new Date(event.at))) {
    const p = state.day.plans.find(p => p.provider === event.provider)
    if (p) {
      p.hold = result.note
      p.pending = []
    }
  }
}
