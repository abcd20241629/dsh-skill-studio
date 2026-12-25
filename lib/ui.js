/**
 * Serves the skill 创造台 UI page (web/index.html + app.css + app.js).
 * The page is a standalone single-page app; the DSH panel embeds it with an
 * iframe (lib/client.js). Everything it needs comes from /api/skill-studio/*.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web')

const ASSETS = new Map([
  ['/skill-studio', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/skill-studio/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/skill-studio/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  ['/skill-studio/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
])

function platformRoute(pathname, asset) {
  return {
    kind: 'exact',
    path: pathname,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('method not allowed')
          return
        }
        const body = await fs.readFile(path.join(WEB_DIR, asset.file))
        res.writeHead(200, {
          'content-type': asset.type,
          'cache-control': 'no-store',
          'content-length': body.length,
        })
        if (req.method === 'HEAD') res.end()
        else res.end(body)
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`ui asset error: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}

export function makeUiRoutes() {
  return Array.from(ASSETS.entries()).map(([pathname, asset]) => platformRoute(pathname, asset))
}
