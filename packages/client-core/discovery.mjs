import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as wait} from 'node:timers/promises'
import {service,port,hostname,createBonjour,displayName,tailName} from '../protocol/discovery.mjs'
const run=promisify(execFile)
const timeout=1500

async function lan(bonjour, timeoutMs, names) {
  let client, browser
  try {
    client = bonjour()
    browser = client.find({...service})
    await wait(timeoutMs)
    return browser.services.filter(s => s?.type === service.type && s.protocol === service.protocol && s.port === port)
      .map(s => {
        const host=hostname(s.host), label=displayName(s.txt?.label)
        if(names && host && label)names[`wss://${host}:${port}/device`]=label
        return host
      })
  } catch {
    return []
  } finally {
    try { browser?.stop() } finally { client?.destroy() }
  }
}

async function tailnet(exec, timeoutMs, labels) {
  try {
    const {stdout} = await exec('tailscale', ['status', '--json'], {
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true
    })
    const {Peer} = JSON.parse(stdout)
    if (!Peer || typeof Peer !== 'object' || Array.isArray(Peer)) return []
    return Object.values(Peer)
      .filter(p => p?.Online === true && Array.isArray(p.Tags) && p.Tags.includes('tag:cloudwork'))
      .map(p => {
        const host=hostname(p.DNSName)
        if(host)labels[`wss://${host}:${port}/device`]=tailName(p)
        return host
      })
  } catch {
    return [] // Tailscale is optional.
  }
}

// Candidates only: the caller chooses a server and verifies its TLS identity before pairing.
export async function discover({bonjour = createBonjour, exec = run, timeoutMs = timeout, names} = {}) {
  const labels={}
  const hosts = await Promise.all([lan(bonjour, timeoutMs, names), tailnet(exec, timeoutMs, labels)])
  if(names)Object.assign(names,labels)
  return [...new Set(hosts.flat().filter(Boolean))].sort().map(host => `wss://${host}:${port}/device`)
}
