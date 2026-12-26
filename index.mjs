import { startService } from './lib/service.mjs'

const instances = new Map()

export default {
  id: 'magpie-keepalive',
  async server(input, options) {
    const port = Number(options?.port ?? 34816)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('保活插件端口无效。')
    if (instances.has(port)) return {}
    // Magpie can bring up the next host before its predecessor releases the port.
    // Retry only binding, never model calls. Leave other plugins in the shared host alone.
    function start() {
      try {
        instances.set(port, startService({ directory: input.directory, port }))
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
        if (!instances.has(port)) console.warn(`[公益站保活] 端口 ${port} 忙，等待释放。`)
        const timer = setTimeout(() => {
          try { start() } catch { console.error('[公益站保活] 启动失败，请检查配置目录与端口。') }
        }, 3000)
        timer.unref?.()
        instances.set(port, { stop: () => clearTimeout(timer) })
      }
    }
    start()
    process.stdin.once('end', () => instances.get(port)?.stop())
    return {}
  },
}
