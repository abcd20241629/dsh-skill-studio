/**
 * DSH plugin entry for skill 创造台.
 *
 * Registers the `/api/skill-studio/*` HTTP bridge on the host web server and
 * the creator-facing studio_* tools (v2 auto-loop). A small watchdog nudges an
 * idle creator while the project's loop state is `running`.
 */
import { makeRoutes } from './http.js'
import { makeUiRoutes } from './ui.js'
import { createHost } from './host.js'
import { createStudioV2 } from './studio-v2.js'

export const name = 'skill-studio'
export const inject = ['webServer']

export function apply(ctx) {
  ctx.inject(['webServer'], (scope) => {
    const host = createHost(ctx)
    const v2 = createStudioV2(host)
    const routes = [...makeRoutes(host), ...v2.routes, ...makeUiRoutes()]
    scope.effect(() => {
      const disposers = routes.map((route) => scope.webServer.register(route))
      let toolDisposers = []
      try {
        const tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools
        toolDisposers = v2.registerTools(tools)
      } catch (error) {
        console.error('[skill-studio] tools unavailable:', error instanceof Error ? error.message : error)
      }
      const timer = setInterval(() => { void v2.tick() }, 5000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => {
        clearInterval(timer)
        for (const dispose of [...disposers, ...toolDisposers]) {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {
            // A route/tool already removed by teardown is not an error.
          }
        }
      }
    }, 'skill-studio: bridge routes')
  })
}
