async function connect() {
  const bridge = window.magpie
  const message = document.getElementById('message')
  const retry = document.getElementById('retry')
  retry.hidden = true
  try {
    const theme = await bridge.ready
    const options = await bridge.options.get()
    const port = Number(options?.port ?? 34816)
    const url = new URL(bridge.service || `http://127.0.0.1:${port}/`)
    url.searchParams.set('theme', theme.dark ? 'dark' : 'light')
    location.replace(url.href)
    setTimeout(() => {
      message.textContent = `本机保活服务未响应，请确认插件已启用且端口 ${port} 未被占用。`
      retry.hidden = false
    }, 5000)
  } catch {
    message.textContent = '无法连接 Magpie。请从 Magpie 侧栏重新打开本插件。'
    retry.hidden = false
  }
}
document.getElementById('retry').onclick = connect
connect()
