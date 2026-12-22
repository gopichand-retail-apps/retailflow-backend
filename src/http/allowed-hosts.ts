import { isIPv6 } from 'node:net'
import type { RequestHandler } from 'express'

const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const authorityPattern = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i

function validHostname(hostname: string): boolean {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return isIPv6(hostname.slice(1, -1))
  }
  return hostname.length <= 253 && hostname.split('.').every((label) => hostnamePattern.test(label))
}

export function allowHosts(setting = process.env.RETAILFLOW_ALLOWED_HOSTS): RequestHandler {
  const configured = setting === undefined ? [] : setting.split(',').map((hostname) => hostname.trim().toLowerCase())
  if (configured.some((hostname) => !validHostname(hostname))) {
    throw new Error('Invalid RETAILFLOW_ALLOWED_HOSTS: provide comma-separated hostnames without wildcards or ports')
  }
  const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', ...configured])

  return (request, response, next) => {
    const hosts = request.headersDistinct.host
    const authority = hosts?.length === 1 ? authorityPattern.exec(hosts[0] ?? '') : null
    const hostname = authority?.[1]
    const port = authority?.[2]
    if (hostname && allowed.has(hostname.toLowerCase()) && (port === undefined || Number(port) <= 65535)) {
      next()
      return
    }
    response.status(421).set('Cache-Control', 'no-store').json({ code: 'HOST_NOT_ALLOWED' })
  }
}
