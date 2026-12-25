/**
 * DSH plugin entry for skill 创造台 (kernel only, no UI).
 *
 * Registers the `/api/skill-studio/*` HTTP bridge on the host web server,
 * wired to a real DSH host adapter (lib/host.js).
 */
import { makeRoutes } from './http.js'
import { makeUiRoutes } from './ui.js'
import { createHost } from './host.js'

export const name = 'skill-studio'
export const inject = ['webServer']

export function apply(ctx) {
  ctx.inject(['webServer'], (scope) => {
    const host = createHost(ctx)
    const routes = [...makeRoutes(host), ...makeUiRoutes()]
    scope.effect(() => {
      const disposers = routes.map((route) => scope.webServer.register(route))
      return () => {
        for (const dispose of disposers) {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {
            // A route already removed by teardown is not an error.
          }
        }
      }
    }, 'skill-studio: bridge routes')
  })
}
