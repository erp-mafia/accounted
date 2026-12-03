import { readFileSync } from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

/**
 * The self-host docs say PORT in .env changes the host port while the server
 * keeps listening on 3000 inside the container. But env_file passes every .env
 * line into the container, and Next's standalone server listens on PORT: with
 * PORT=8080 in .env the server moved to 8080, the 127.0.0.1:8080->3000 mapping
 * reached nothing, the healthcheck on 3000 failed and the cron sidecar
 * (depends_on: service_healthy) never started. `environment:` wins over
 * env_file, so the compose file pins the container's PORT there.
 */
type Service = {
  env_file?: string | string[]
  environment?: string[] | Record<string, string | number>
  ports?: string[]
  healthcheck?: { test?: string[] }
}
type ComposeFile = { services: Record<string, Service> }

const compose = yaml.load(readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8')) as ComposeFile
const app = compose.services.app

function envValue(service: Service, key: string): string | undefined {
  const env = service.environment
  if (!env) return undefined
  if (Array.isArray(env)) {
    // Compose keeps the last entry of a key listed twice.
    const entry = env.findLast((line) => line.split('=')[0] === key)
    return entry === undefined ? undefined : entry.slice(key.length + 1)
  }
  return env[key] === undefined ? undefined : String(env[key])
}

describe('docker-compose.yml: the port the app listens on inside the container', () => {
  it('pins PORT=3000 in environment, which wins over a PORT in .env', () => {
    expect(app.env_file).toBeDefined()
    expect(envValue(app, 'PORT')).toBe('3000')
  })

  it('maps the host port from PORT onto 3000 and health-checks 3000', () => {
    expect(app.ports?.length).toBeGreaterThan(0)
    // The host side stays PORT's, so .env still chooses the host port.
    expect(app.ports?.every((mapping) => /^(?:[\d.]+:)?\$\{PORT(?::-\d+)?\}:3000$/.test(mapping))).toBe(true)
    expect(app.healthcheck?.test?.join(' ')).toContain('http://127.0.0.1:3000/')
  })

  it('points the cron sidecar at port 3000', () => {
    expect(envValue(compose.services.cron, 'APP_URL')).toBe('http://app:3000')
  })
})
