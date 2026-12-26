import { dateOf, due, finish, InputError, maintain, reserve, timeOf, validateConfig } from './schedule.mjs'
import { prompts } from './prompts.mjs'
import { GatewayError } from './gateway.mjs'

export class Conflict extends Error {}

function snapshot(state, now) {
  const active = new Set(state.config.targets.map(t => t.provider))
  const plans = state.day?.date === dateOf(now) ? state.day.plans.filter(p => active.has(p.provider)) : []
  return {
    config: state.config, revision: state.revision, date: dateOf(now),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    plans: plans.map(p => ({ ...p, pending: p.pending.map(timeOf) })),
    events: state.events.map(({ slot, prompt, ...e }) => ({
      ...e, date: dateOf(new Date(e.at)), slot: timeOf(slot), text: prompts[prompt] || '',
    })),
  }
}

export function createRuntime({ store, gateway, clock = () => new Date() }) {
  let preparing = false
  let stopped = false

  function save(revision, config) {
    return store.update(state => {
      if (config && revision !== state.revision) throw new Conflict('设置已在其他页面修改，请重新载入后再保存。')
      const now = clock()
      const previous = state.config
      state.config = config ?? { ...previous, enabled: false }
      state.revision++
      maintain(state, now, previous)
      return snapshot(state, now)
    })
  }

  return {
    status() {
      return store.update(state => {
        const now = clock()
        maintain(state, now)
        return snapshot(state, now)
      })
    },
    async catalog() {
      return { providers: (await gateway.catalog()).providers, prompts }
    },
    async configure(input) {
      const { revision, config } = input ?? {}
      const clean = validateConfig(config)
      if (clean.targets.length) {
        const { lookup } = await gateway.catalog()
        for (const target of clean.targets) {
          const { error } = lookup(target)
          if (error) throw new InputError(`${target.provider} 的选择已失效。${error}`)
        }
      }
      return save(revision, clean)
    },
    pause() { return save() },
    stop() { stopped = true },
    async tick() {
      if (preparing || stopped) return
      preparing = true
      let task
      try {
        const ready = store.update(state => {
          const now = clock()
          maintain(state, now)
          return !!due(state, now)
        })
        if (!ready) return
        let lookup
        try {
          lookup = (await gateway.catalog()).lookup
        } catch (err) {
          lookup = () => ({ error: err instanceof GatewayError ? err.message : '无法确认供应商，本次跳过。' })
        }
        if (stopped) return
        // Only take one slot per tick. Re-check time and the saved selection after
        // network I/O. The attempt is durably consumed before the first byte is sent.
        task = store.update(state => reserve(state, clock(), lookup))
      } finally {
        preparing = false
      }
      if (!task) return
      const result = await gateway.send(task)
      store.update(state => finish(state, task.id, result, clock()))
    },
  }
}
