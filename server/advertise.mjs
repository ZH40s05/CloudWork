import {service,port,hostname,createBonjour} from '../packages/protocol/discovery.mjs'

export function advertisedHost(url) {
  const match = typeof url === 'string' && /^wss:\/\/([a-zA-Z0-9.-]+):7576\/device$/.exec(url)
  const host = match && hostname(match[1])
  if (!host) throw new TypeError('广播地址必须是 wss://主机名:7576/device')
  return host
}

export function advertise(url, {bonjour = createBonjour, label} = {}) {
  const host = advertisedHost(url)
  const client = bonjour()
  let published
  try {
    published = client.publish({...service, name: host.slice(0, 63), port, host, ...(label?{txt:{label}}:{})})
  } catch (error) {
    client.destroy()
    throw error
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    let closed = false
    function close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      client.destroy()
    }
    const timer = setTimeout(close, 500)
    try { published.stop(close) } catch { close() }
  }
}
