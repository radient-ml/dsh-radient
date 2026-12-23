/**
 * Radient for DeepSeek Harness — host plugin entry.
 *
 * The host owns account OAuth, the owner-only `/api/radient/*` fetch routes,
 * the Radient MCP server registration, the Voice Lock speech provider, and the
 * Agent Hub skills library. The browser half lives in client.js.
 */
import { RadientHost } from './src/host.js'
import { createHubSkillProvider } from './src/hub.js'

export const name = 'radient'

/**
 * Optional services: every registration is made inside a scoped `ctx.inject`
 * so the plugin still activates when a service (speech, skills, connection, mcp
 * manager) is absent from a narrower composition. The routes/state then report
 * the capability as unavailable instead of failing activation.
 */
export async function apply(ctx, config) {
  const host = new RadientHost({ ctx, config })
  await host.init()

  ctx.effect(() => async () => { await host.dispose() })

  ctx.inject(['connection'], (subctx) => {
    subctx.effect(() => host.registerRoutes(subctx.connection))
  })

  ctx.inject(['mcpManager'], (subctx) => {
    subctx.effect(() => {
      host.syncMcpRegistration({ force: true })
      return () => host.disposeMcpRegistration()
    })
  })

  ctx.inject(['speechToText'], (subctx) => {
    subctx.effect(() => subctx.speechToText.register(host.createSpeechProvider()))
  })

  ctx.inject(['skills'], (subctx) => {
    subctx.effect(() => {
      const dispose = subctx.skills.registerProvider((control) => {
        host.hubControl = control
        return createHubSkillProvider(host)
      })
      return () => {
        host.hubControl = null
        return dispose()
      }
    })
  })

  // Don't arm the Hub poller while signed out. Sign-in arms it once, and
  // sign-out / an invalid refresh stops it again.
  if (host.signedIn) host.startBackgroundSync()
}
