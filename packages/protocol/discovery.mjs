import Bonjour from 'bonjour-service'
import {isIPv4} from 'node:net'
export const service = {type: 'cloudwork', protocol: 'tcp'}
export const port = 7576

export const tailIP=ip=>isIPv4(ip) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
export const tailName=node=>hostname(node?.DNSName)?.split('.')[0] || displayName(node?.HostName)

// Display only: never turn TXT data into a connection address.
export function displayName(value) {
  if(typeof value!=='string'||value.length>40||!value.isWellFormed()||/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value))return
  return value.trim()
}

// Only DNS labels are accepted for routing.
export function hostname(value) {
  if (typeof value !== 'string' || value.length > 254 || !/^[a-zA-Z0-9.-]+$/.test(value)) return
  const host = value.replace(/\.$/, '').toLowerCase()
  const labels = host.split('.')
  if (host.length > 253 || labels.at(-1) === 'localhost') return
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return
  if (/^(?:[0-9]+|0x[a-f0-9]*)$/.test(labels.at(-1))) return
  try { if (new URL(`wss://${host}`).hostname === host) return host } catch {}
}

export function createBonjour() {
  const ignore = () => {}
  const client = new Bonjour({}, ignore)
  client.server.mdns.on('error', ignore)
  return client
}
