/**
 * Live mounting of MCP servers through the `@deepseek-ai/dsh-mcp-client` host.
 *
 * Since `dsh-v0.3.0-rc.4` the MCP client package exposes `McpClientHost`, the
 * service a plugin that manages MCP servers creates for itself
 * (`packages/mcp/mcp-client/src/host.ts:90`). `host.mount(config)` is the only
 * way to add a server and the returned instance's `dispose()` the only way to
 * remove one; the instance's `ready` resolves with an
 * `McpConnectionStatusHandle` (`connected`, `toolCount`) once activation
 * finished, which is how this plugin observes a server without enumerating the
 * tool registry (rc.4 has no `tools.schemas()`).
 *
 * The host is created on THIS plugin's own context, never in a scope of its
 * own: the instances it mounts run below that context and register every tool
 * through it, and a scoped registration lands in a layer that only that scope
 * and its descendants can see. These servers are the deployment's, so every
 * Agent must see their tools: the global layer, exactly where a `cordis.yml`
 * Loader entry mounting `@deepseek-ai/dsh-mcp-client` lands. One instance per
 * server keeps eviction independent and one server's failure contained.
 *
 * @module dsh-project-context/mcp/runtime
 */

import type { Context } from '@deepseek-ai/cordis'
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client'
import type {
  Config as McpClientConfig,
  McpCloseResult,
  McpConnectionStatusHandle,
  McpServerInstance,
} from '@deepseek-ai/dsh-mcp-client'

/** One resolved MCP client configuration, as the runtime mounts it. */
export type McpServerConfig = McpClientConfig

/** One mounted server: its config and the status handle its activation resolved. */
export interface MountedMcpServer {
  /** The config this mount was created from. */
  readonly config: McpServerConfig
  /**
   * The instance's status handle. Its presence means `ready` resolved, which is
   * NOT `connected`: with `failOnStartupError: false` an instance activates
   * after a failed first attempt and keeps reconnecting in the background.
   */
  readonly status: McpConnectionStatusHandle
}

/** The mount surface this module needs from `McpClientHost`. */
export interface McpHost {
  /**
   * Mount one server instance below the host.
   * @param config - the resolved MCP client configuration.
   * @returns the instance's activation and disposal.
   */
  mount(config: McpServerConfig): McpServerInstance
}

/**
 * A mount whose activation was refused.
 *
 * Carries whether the disposal that followed the refusal confirmed cleanup: an
 * unconfirmed one may have left a process behind, so the manager must not start
 * a replacement over it.
 */
export class McpMountError extends Error {
  /** Whether the cleanup after the refused activation confirmed closure. */
  readonly cleanupConfirmed: boolean

  /**
   * @param cause - the activation failure.
   * @param cleanupConfirmed - whether the follow-up disposal confirmed closure.
   */
  constructor(cause: unknown, cleanupConfirmed: boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'McpMountError'
    this.cleanupConfirmed = cleanupConfirmed
  }
}

/** Live mount/dispose of MCP servers for one host context. */
export interface McpRuntime {
  /**
   * Mount one server and await its activation.
   * @param config - the resolved MCP client configuration.
   * @returns the mount and its status handle.
   * @throws {McpMountError} when activation is refused; the instance has been disposed.
   */
  mount(config: McpServerConfig): Promise<MountedMcpServer>
  /**
   * Dispose one mounted server by name; a name with no mount is ignored.
   * @returns the instance's latest cleanup result, or `undefined` when there was
   *   no mount or activation never registered a connection generation.
   * @throws when the instance's own disposal rejects.
   */
  disposeServer(serverName: string): Promise<McpCloseResult | undefined>
  /** Dispose every mount this runtime owns and wait for each teardown to settle. */
  dispose(): Promise<void>
}

/** Dependency seam: the MCP host this runtime mounts through. */
export interface McpRuntimeOptions {
  /**
   * The MCP host to mount through. Defaults to a real `McpClientHost` created
   * on the owner context; an injected seam exists so a spec can drive the
   * status handle and the close result without spawning a child process.
   */
  readonly host?: McpHost
}

/**
 * Whether a disposal confirmed its cleanup.
 * @param result - the instance's latest close result; `undefined` means no
 *   connection generation was ever opened, so there is nothing to clean up.
 * @returns true when transport closure is confirmed and no cleanup error was recorded.
 */
export function cleanupConfirmed(result: McpCloseResult | undefined): boolean {
  return result === undefined || (result.closeConfirmed && result.cleanupError === undefined)
}

/**
 * Create the runtime for one owner context.
 *
 * An owning effect is registered on `ctx`, so unloading the plugin tears down
 * every server it mounted even if a caller forgot to. Teardown walks the
 * mounts explicitly rather than relying on the owner's own unload, because
 * that unload is not told to start until the children have already been
 * quiesced.
 *
 * @param ctx - the owner context (its dependency API is inherited by each mount).
 * @param options - the mount seam; omit to mount through the real MCP client host.
 * @returns the runtime.
 */
export function createMcpRuntime(ctx: Context, options: McpRuntimeOptions = {}): McpRuntime {
  // `isolate` gives the host its own `mcpClientHost` service scope, so this
  // plugin's host never collides with another provider of that name; the
  // instances still run below this plugin's own Fiber and its global layer.
  const host: McpHost = options.host ?? new McpClientHost(ctx.isolate('mcpClientHost'))
  const instances = new Map<string, { readonly config: McpServerConfig; readonly instance: McpServerInstance }>()

  const disposeAll = async (): Promise<void> => {
    const live = [...instances.values()]
    instances.clear()
    for (const { config, instance } of live.reverse()) {
      try {
        const result = await instance.dispose()
        if (!cleanupConfirmed(result)) {
          ctx.logger.warn(`dsh-project-context: unmounting "${config.serverName}" did not confirm cleanup${result?.cleanupError === undefined ? '' : `: ${result.cleanupError}`}`)
        }
      } catch (error: unknown) {
        // Teardown must not stop at the first refusal: the remaining servers
        // would stay connected with nothing left holding their handles.
        ctx.logger.warn(`dsh-project-context: unmounting "${config.serverName}" failed: ${String(error)}`)
      }
    }
  }

  // Async effect: Cordis awaits the returned disposer while the plugin unloads,
  // so a host shutdown cannot leave a child process behind.
  ctx.effect(() => () => disposeAll(), 'dsh-project-context.mcpServers()')

  return {
    async mount(config) {
      const instance = host.mount(config)
      let status: McpConnectionStatusHandle
      try {
        // One server must never fail the whole pass: a refused activation is a
        // per-server state the card renders, not a reason to skip the others.
        status = await instance.ready
      } catch (error: unknown) {
        let confirmed = false
        try {
          confirmed = cleanupConfirmed(await instance.dispose())
        } catch (disposeError: unknown) {
          ctx.logger.warn(`dsh-project-context: disposing the refused mount of "${config.serverName}" failed: ${String(disposeError)}`)
        }
        throw new McpMountError(error, confirmed)
      }
      instances.set(config.serverName, { config, instance })
      return { config, status }
    },
    async disposeServer(serverName) {
      const mounted = instances.get(serverName)
      if (mounted === undefined) return undefined
      try {
        return await mounted.instance.dispose()
      } finally {
        // Dropped only once the disposal settled, never before it.
        instances.delete(serverName)
      }
    },
    dispose: disposeAll,
  }
}

/**
 * Select the live tool names belonging to one server's namespace.
 *
 * MCP public tool names are `mcp__<serverName>__<rawName>`, normalized and
 * hash-suffixed when needed, so a namespace is always matched by PREFIX.
 *
 * @param serverName - the server namespace to look for.
 * @param toolNames - every live tool name.
 * @returns the matching live tool names, in registry order.
 */
export function toolsOfServer(serverName: string, toolNames: Iterable<string>): string[] {
  const prefix = `mcp__${serverName}__`
  const found: string[] = []
  for (const name of toolNames) {
    if (name.startsWith(prefix)) found.push(name)
  }
  return found
}
