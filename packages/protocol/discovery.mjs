import Bonjour from 'bonjour-service'
export const service = {type: 'cloudwork', protocol: 'tcp'}
export const port = 7576

// Only DNS labels are accepted. Never interpret peer-supplied URLs, IPs or TXT data.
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
