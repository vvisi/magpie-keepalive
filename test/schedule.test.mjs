import { describe, expect, test } from 'bun:test'
import { drawSlots, due, finish, GAP, initialState, InputError, maintain, reserve, validateConfig, workMinutes } from '../lib/schedule.mjs'
import { nextPrompt, prompts } from '../lib/prompts.mjs'

const target = { provider: 'demo', account: 'a'.repeat(24), model: 'demo/mini' }
const at = (hour, minute = 0, day = 14, second = 0) => new Date(2026, 11, day, hour, minute, second)
const config = extras => ({ ...initialState().config, enabled: true, targets: [target], ...extras })
const first = () => 0
const last = n => n - 1

function activate(now = at(8), extras = {}, rng = first) {
  const state = initialState()
  const previous = state.config
  state.config = validateConfig(config(extras))
  maintain(state, now, previous, rng)
  return state
}

function edit(state, changes, now) {
  const prev = state.config
  state.config = validateConfig({ ...prev, ...changes })
  maintain(state, now, prev, first)
}

describe('工作时段和每日预算', () => {
  test('默认暂停且未选中任何站点，启用必须明确选择', () => {
    const state = initialState()
    expect(state.config.enabled).toBe(false)
    expect(state.config.targets).toEqual([])
    expect(() => validateConfig({ ...state.config, enabled: true })).toThrow(InputError)
    maintain(state, at(9))
    expect(due(state, at(9))).toBeNull()
  })

  test('拒绝无效时段、重复站点、错误账号或跨供应商模型', () => {
    for (const bad of [null, { days: [] }, { days: [0] }, { lunch: ['12:00', '10:30'] }, { lunch: false }, { start: '9:00' },
      { start: '18:00' }, { end: '24:00' }, { end: '09:15', lunch: null }, { min: 0 }, { max: 9 }, { min: 3.1 },
      { targets: [target, target] }, { targets: [{ ...target, account: 'raw' }] }, { targets: [{ ...target, model: 'other/mini' }] }]) {
      expect(() => validateConfig(bad === null ? bad : config(bad))).toThrow(InputError)
    }
  })

  test('次数两端均能取到，按供应商分别抽取，计划不会每次轮询重排', () => {
    const targets = [target, { ...target, provider: 'cloud', model: 'cloud/mini' }]
    const state = activate(at(8), { targets }, last)
    expect(state.day.plans.map(p => p.pending.length)).toEqual([4, 4])
    expect(activate().day.plans[0].pending).toHaveLength(2)
    const saved = JSON.stringify(state.day)
    maintain(state, at(8, 55))
    expect(JSON.stringify(state.day)).toBe(saved)
    expect(state.day.plans[0].pending.at(-1)).toBe(17 * 60 + 59)
  })

  test('连续检查 2000 组随机排期，覆盖午休、边界和不足一天的情况', () => {
    const work = workMinutes(config())
    for (let i = 0; i < 2000; i++) {
      const available = work.slice(i % (work.length + 1))
      const count = 1 + i % 8
      const slots = drawSlots(available, count)
      expect(slots.length).toBe(Math.min(count, Math.ceil(available.length / GAP)))
      expect(slots.every((v, j) => v >= 540 && v < 1080 && (v < 720 || v >= 810) && available.includes(v) && (!j || v - slots[j - 1] >= GAP))).toBe(true)
    }
  })

  test('午休和下班之后不会趁宽限期发送，错过的请求不会补发', () => {
    const state = activate()
    state.day.plans[0].pending = [719, 1079]
    expect(reserve(state, at(12), () => ({}))).toBeNull()
    expect(reserve(state, at(18), () => ({}))).toBeNull()
    expect(state.events.map(e => e.status)).toEqual(['skipped', 'skipped'])
    const late = activate()
    expect(reserve(late, at(11), () => ({}))).toBeNull()
    expect(late.day.plans[0].pending).toHaveLength(1)
    expect(late.events[0].status).toBe('skipped')
  })

  test('周末默认不执行，选择周末可执行，周一生成新计划', () => {
    const state = activate(at(8, 0, 13))
    expect(state.day.plans).toHaveLength(0)
    edit(state, { days: [7, 1] }, at(8, 35, 13))
    expect(due(state, at(9, 0, 13))).not.toBeNull()
    maintain(state, at(7), null, last)
    expect(state.day.date).toBe('2026-12-14')
    expect(state.day.plans[0].goal).toBe(4)
  })

  test('当天中途启用只使用未来时段，余量不足时缩减次数', () => {
    expect(activate(at(17, 55)).day.plans[0].pending).toEqual([1076])
    expect(activate(at(18)).day.plans[0].pending).toEqual([])
    expect(activate(at(12, 21)).day.plans[0].pending[0]).toBe(810)
  })

  test('从实际发出时间算满 15 分钟，不提前发出下一次请求', () => {
    const state = activate(at(8), { min: 2, max: 2, end: '09:16', lunch: null })
    expect(state.day.plans[0].pending).toEqual([540, 555])
    const task = reserve(state, at(9, 0, 14, 53), () => ({}))
    finish(state, task.id, { status: 'ok', note: 'ok' }, at(9, 1))
    expect(due(state, at(9, 15, 14, 52))).toBeNull()
    expect(due(state, at(9, 15, 14, 53))).not.toBeNull()
  })

  test('两家都在等待回复时，第三家到期需等其中一家结束', () => {
    const targets = ['a', 'b', 'c'].map(provider => ({ ...target, provider, model: provider + '/mini' }))
    const state = activate(at(8), { targets })
    const a = reserve(state, at(9), () => ({}))
    const b = reserve(state, at(9, 0, 14, 30), () => ({}))
    expect(b).toBeTruthy()
    expect(reserve(state, at(9, 1), () => ({}))).toBeNull()
    finish(state, a.id, { status: 'ok', note: 'ok' }, at(9, 1))
    expect(due(state, at(9, 1)).provider).toBe('c')
  })

  test('给发送方留出写入结果的时间，超过 4 分钟仍无结果才记为未知', () => {
    const state = activate()
    reserve(state, at(9), () => ({}))
    maintain(state, at(9, 3, 14, 1))
    expect(state.events[0].status).toBe('sending')
    maintain(state, at(9, 4, 14, 1))
    expect(state.events[0].status).toBe('unknown')
    expect(state.day.plans[0].used).toBe(1)
    expect(due(state, at(9, 5))).toBeNull()
  })

  test('暂停、重新添加、换模型及调时均不重复使用已消费的次数', () => {
    const state = activate()
    const task = reserve(state, at(9), () => ({}))
    finish(state, task.id, { status: 'ok', note: 'ok' }, at(9))
    edit(state, { enabled: false, targets: [] }, at(9, 1))
    expect(state.day.plans[0].pending).toEqual([])
    edit(state, { enabled: true, targets: [{ ...target, model: 'demo/tiny' }] }, at(9, 2))
    expect(state.day.plans[0].pending).toEqual([555])
    edit(state, { start: '10:00' }, at(9, 3))
    expect(state.day.plans[0].pending).toEqual([600])
    expect(reserve(state, at(10), () => ({}))).toBeTruthy()
    edit(state, { end: '20:00' }, at(11))
    expect(state.day.plans[0].pending).toEqual([])
    expect(state.events[0].status).toBe('unknown')
  })

  test('限流后只暂停相应站点，当日不再安排，次日恢复', () => {
    const state = activate(at(8), { targets: [target, { ...target, provider: 'b', model: 'b/m' }] })
    const firstTask = reserve(state, at(9), () => ({}))
    finish(state, firstTask.id, { status: 'failed', note: '429', hold: true }, at(9))
    expect(state.day.plans[0].pending).toEqual([])
    expect(due(state, at(9)).provider).toBe('b')
    edit(state, { end: '20:00' }, at(9, 1))
    expect(state.day.plans[0].pending).toEqual([])
    maintain(state, at(8, 0, 15), null, first)
    expect(due(state, at(9, 0, 15)).provider).toBe('demo')
  })

  test('内置请求去重，连续 1000 次都不会重复最近 72 条', () => {
    const recent = []
    expect(new Set(prompts).size).toBe(96)
    for (let i = 0; i < 1000; i++) {
      const old = recent.slice()
      const index = nextPrompt(recent)
      expect(prompts[index].length).toBeLessThan(48)
      expect(old.includes(index)).toBe(false)
    }
    expect(recent).toHaveLength(72)
  })
})
