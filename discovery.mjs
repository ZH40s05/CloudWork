import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as wait} from 'node:timers/promises'
import Bonjour from 'bonjour-service'

const run = promisify(execFile)
const service = {type: 'cloudwork', protocol: 'tcp'}
const port = 7576
const timeout = 1500

// Only DNS labels are accepted. Never interpret peer-supplied URLs, IPs or TXT data.
function hostname(value) {
  if (typeof value !== 'string' || value.length > 254 || !/^[a-zA-Z0-9.-]+$/.test(value)) return
  const host = value.replace(/\.$/, '').toLowerCase()
  const labels = host.split('.')
  if (host.length > 253 || labels.at(-1) === 'localhost') return
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return
  if (/^(?:[0-9]+|0x[a-f0-9]*)$/.test(labels.at(-1))) return
  try { if (new URL(`wss://${host}`).hostname === host) return host } catch {}
}

function createBonjour() {
  const ignore = () => {}
  const client = new Bonjour({}, ignore)
  client.server.mdns.on('error', ignore)
  return client
}

async function lan(bonjour, timeoutMs) {
  let client, browser
  try {
    client = bonjour()
    browser = client.find({...service})
    await wait(timeoutMs)
    return browser.services.filter(s => s?.type === service.type && s.protocol === service.protocol && s.port === port)
      .map(s => hostname(s.host))
  } catch {
    return []
  } finally {
    try { browser?.stop() } finally { client?.destroy() }
  }
}

async function tailnet(exec, timeoutMs) {
  try {
    const {stdout} = await exec('tailscale', ['status', '--json'], {
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true
    })
    const {Peer} = JSON.parse(stdout)
    if (!Peer || typeof Peer !== 'object' || Array.isArray(Peer)) return []
    return Object.values(Peer)
      .filter(p => p?.Online === true && Array.isArray(p.Tags) && p.Tags.includes('tag:cloudwork'))
      .map(p => hostname(p.DNSName))
  } catch {
    return [] // Tailscale is optional.
  }
}

// Candidates only: the caller chooses a server and verifies its TLS identity before pairing.
export async function discover({bonjour = createBonjour, exec = run, timeoutMs = timeout} = {}) {
  const hosts = await Promise.all([lan(bonjour, timeoutMs), tailnet(exec, timeoutMs)])
  return [...new Set(hosts.flat().filter(Boolean))].sort().map(host => `wss://${host}:${port}/device`)
}

export function advertise(url, {bonjour = createBonjour} = {}) {
  const match = typeof url === 'string' && /^wss:\/\/([a-zA-Z0-9.-]+):7576\/device$/.exec(url)
  const host = match && hostname(match[1])
  if (!host) throw new TypeError('广播地址必须是 wss://主机名:7576/device')
  const client = bonjour()
  let published
  try {
    published = client.publish({...service, name: host.slice(0, 63), port, host})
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
