/**
 * The MCP server manager: the plugin's MCP entry point.
 *
 * It owns three things the plugin entry must not: the serialized reconcile
 * queue, the live mount map, and the per-server states the Settings card
 * renders. Nothing here throws into a host hook — a settings commit, a plugin
 * unload and a mount refusal all resolve into state.
 *
 * @module dsh-project-context/mcp/manager
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only: the service merge and the credential-ref type. The package is a
// type dependency only — its runtime is not in the host's module-fallback tree,
// so a value import here would fail the plugin's own import.
import type {} from '@deepseek-ai/dsh-credentials'
import { reconcile, type McpServerStatus } from './reconcile.ts'
import {
  cleanupConfirmed,
  createMcpRuntime,
  McpMountError,
  type McpHost,
  type McpRuntime,
  type McpServerConfig,
  type MountedMcpServer,
} from './runtime.ts'
import type { McpManagerConfig, McpServerEntry } from './types.ts'

/**
 * How long ONE tick's retry confirmation window waits, in milliseconds.
 *
 * A remounted instance has already awaited its `ready`, but with an
 * effectively unbounded reconnect policy a failed first attempt is not the end
 * of the story: the instance keeps reconnecting in the background, so the
 * window gives that retry a bounded chance to reach `connected`.
 */
const RETRY_CONFIRM_TIMEOUT_MS = 5_000

/** Delay between status-handle reads inside the confirmation window. */
const RETRY_CONFIRM_POLL_MS = 250

/**
 * The redacted, card-facing reason of a server whose predecessor did not
 * confirm its cleanup. The raw close result stays host-local in the log.
 */
const CLEANUP_UNCONFIRMED_REASON = 'the previous connection did not confirm cleanup; restart the host to mount this server again'

/** The health vocabulary: one tri-state per managed server. */
export type McpHealthStatus = 'ok' | 'down' | 'ignored'

/**
 * Why a server is `down`.
 *
 * Allow-listed by construction: these literals are the only values that can
 * reach a notice or the HTTP route, so no raw mount error — which can carry a
 * credentialed URL or a `stdio` argument — is ever published.
 */
export type McpDownReasonCode = 'no-tools-after-reconnect' | 'mount-threw' | 'remounts-exhausted' | 'cleanup-unconfirmed'

/**
 * One server's liveness as of a health tick.
 *
 * `ok` and `ignored` are not the same thing: `ignored` means the server's state
 * is deliberate or structural (`disabled`, an `invalid` duplicate) and
 * therefore neither retried nor notified.
 */
export interface McpHealth {
  /** The entry's `serverName`. */
  readonly serverName: string
  /** Tri-state liveness. */
  readonly status: McpHealthStatus
  /** Present only when {@link status} is `down`. */
  readonly reasonCode?: McpDownReasonCode
  /** Plugin-owned text, present only for the plugin-generated reason codes. */
  readonly detail?: string
}

/** Services the manager reads. */
export interface McpManagerContext {
  /** The owner context, whose plugin API mounts each server. */
  readonly ctx: Context
  /** Read the authoritative namespace document. */
  readonly read: () => McpManagerConfig
  /** The host logger. */
  readonly log: { warn(message: string): void }
  /** The MCP host to mount through; defaults to a real `McpClientHost`. */
  readonly host?: McpHost
  /**
   * Retry-window timings, defaulted to the production constants. Exposed so a
   * spec can drive the confirmation window without waiting 5 s per case; the
   * shipped values are {@link RETRY_CONFIRM_TIMEOUT_MS} /
   * {@link RETRY_CONFIRM_POLL_MS}.
   */
  readonly retry?: {
    /** Total budget for ONE tick's shared confirmation window, in ms. */
    readonly confirmTimeoutMs?: number
    /** Delay between status reads inside that window, in ms. */
    readonly confirmPollMs?: number
  }
}

/**
 * The plugin-facing manager surface.
 */
export interface McpManager {
  /** Reconcile the live mounts with the current document, serialized. */
  reconcile(): Promise<void>
  /** The last pass's per-entry states, in document order. */
  statuses(): readonly McpServerStatus[]
  /** `serverName`s this manager currently holds a live mount for. */
  mountedServerNames(): readonly string[]
  /**
   * Project every managed server's liveness from its status handle, now.
   *
   * Never the cached {@link statuses} for liveness: a server that connected
   * once and died later keeps reporting `mounted` there until the next pass.
   * The handle is read at the moment of the call, and `ready` (the instance
   * activated) is kept apart from `connected` (a live generation with tools).
   * @returns one {@link McpHealth} per document entry, in document order.
   */
  healthSnapshot(exhausted?: readonly string[]): readonly McpHealth[]
  /**
   * The `serverName`s whose consecutive-remount budget is spent.
   *
   * The loop labels their outage `remounts-exhausted`; the budget itself stays
   * enforced here, next to the counter that records it.
   * @returns one `serverName` per exhausted outage.
   */
  exhaustedServerNames(): readonly string[]
  /**
   * Reconnect the named servers by evicting and re-mounting them, then confirm
   * the outcome against their status handles in ONE shared bounded window.
   *
   * Serialized through the same queue as {@link reconcile}, so it cannot
   * interleave with a settings-driven pass. A server whose consecutive-remount
   * budget is spent, or whose predecessor did not confirm its cleanup, is
   * skipped — its notice is kept, not its churn.
   * @param servers - `serverName`s to retry, in the order they were observed down.
   * @returns the `serverName`s whose remount actually connected with tools.
   */
  retryUnhealthy(servers: readonly string[]): Promise<readonly string[]>
  /** Stop every mounted server and drain the queue. */
  dispose(): Promise<void>
}

/**
 * How many consecutive remounts ONE outage may consume.
 *
 * A permanently dead endpoint must not be torn down and rebuilt 1,440 times a
 * day, and a connected-but-tool-less server must not be remounted forever.
 * Once the budget is spent the loop stops remounting and keeps a single notice
 * — with `remounts-exhausted` as its reason — until a healthy observation
 * resets the counter.
 */
export const MAX_REMOUNT_ATTEMPTS = 5

/**
 * Whether a mounted server is live: its status handle reports a connected
 * generation that registered at least one tool.
 * @param mounted - the mount record.
 * @returns true when connected with tools.
 */
function isLive(mounted: MountedMcpServer | undefined): boolean {
  if (mounted === undefined) return false
  const status = mounted.status.current()
  return status.state === 'connected' && status.toolCount > 0
}

/** The plugin-owned manager. */
export function createMcpManager(context: McpManagerContext): McpManager {
  const runtime: McpRuntime = createMcpRuntime(
    context.ctx,
    context.host === undefined ? {} : { host: context.host },
  )
  /** `serverName` → its mount: the config and the status handle `ready` resolved. */
  const mounted = new Map<string, MountedMcpServer>()
  /** `serverName` → why its mount attempt was refused. Sticky until a retry. */
  const mountFailures = new Map<string, string>()
  /**
   * `serverName`s whose last disposal did not confirm cleanup, or rejected.
   *
   * Terminal until a host restart: a predecessor that may still hold a process
   * must never get a replacement beside it, so such a server is neither
   * remounted by a pass nor retried by the health loop, and spends no budget.
   */
  const cleanupBlocked = new Set<string>()
  /**
   * `serverName` → consecutive remounts that produced no live connection.
   *
   * One counter per outage: reset by a healthy observation (the confirmation
   * window, or the entry leaving the document) and never by the attempt itself.
   */
  const remountAttempts = new Map<string, number>()
  const confirmTimeoutMs = context.retry?.confirmTimeoutMs ?? RETRY_CONFIRM_TIMEOUT_MS
  const confirmPollMs = context.retry?.confirmPollMs ?? RETRY_CONFIRM_POLL_MS
  let statuses: readonly McpServerStatus[] = []
  /** The entries of the last pass, so a retry window can refresh the card states. */
  let entriesSeen: readonly McpServerEntry[] = []
  let stopped = false
  /** Serializes passes: a fast sequence of commits must not interleave mounts. */
  let tail: Promise<void> = Promise.resolve()

  /** Mount refusals plus the redacted cleanup blocks, as `reconcile` reads them. */
  const failures = (): ReadonlyMap<string, string> => {
    if (cleanupBlocked.size === 0) return mountFailures
    const merged = new Map(mountFailures)
    for (const serverName of cleanupBlocked) merged.set(serverName, CLEANUP_UNCONFIRMED_REASON)
    return merged
  }

  /** The mounted configs, as `reconcile` compares them. */
  const mountedConfigs = (): ReadonlyMap<string, McpServerConfig> =>
    new Map([...mounted].map(([serverName, record]) => [serverName, record.config]))

  /** Activated mounts whose handle does not report a connected generation with tools. */
  const notLive = (): ReadonlySet<string> =>
    new Set([...mounted].filter(([, record]) => !isLive(record)).map(([serverName]) => serverName))

  /** Recompute the card states from the last pass's entries and the live handles. */
  const refreshStatuses = (): void => {
    statuses = reconcile({
      entries: entriesSeen,
      mounted: mountedConfigs(),
      failures: failures(),
      emptyNamespaces: notLive(),
    }).statuses
  }

  /**
   * Record a terminal cleanup block. The detail stays host-local in the log;
   * only the redacted reason reaches the card and only a reason code the route.
   */
  const blockCleanup = (serverName: string, detail: string): void => {
    cleanupBlocked.add(serverName)
    context.log.warn(`dsh-project-context: MCP server "${serverName}" did not confirm cleanup (${detail}); it stays down until a host restart`)
  }

  /**
   * Dispose one mount and report whether its cleanup was confirmed.
   *
   * The record is kept until `dispose()` settles, and its close result decides
   * what happens next: an unconfirmed closure, a recorded cleanup error or a
   * rejected disposal is a terminal `cleanup-unconfirmed` block, because a new
   * instance started over an unconfirmed predecessor can leave two processes
   * for one server.
   * @param serverName - the server to evict; a name with no mount is a no-op.
   * @returns true when the eviction confirmed its cleanup.
   */
  const unmount = async (serverName: string): Promise<boolean> => {
    let closure: Awaited<ReturnType<McpRuntime['disposeServer']>>
    try {
      closure = await runtime.disposeServer(serverName)
    } catch (error: unknown) {
      mounted.delete(serverName)
      blockCleanup(serverName, `disposal rejected: ${String(error)}`)
      return false
    }
    mounted.delete(serverName)
    if (!cleanupConfirmed(closure)) {
      blockCleanup(serverName, closure?.cleanupError ?? 'transport closure unconfirmed')
      return false
    }
    return true
  }

  const pass = async (): Promise<void> => {
    const stored = context.read()
    const entries: McpServerEntry[] = []
    for (const entry of stored.servers) {
      if (!entry.enabled) {
        entries.push(entry)
        continue
      }
      try {
        entries.push(await resolveEntrySecrets(context.ctx, entry))
        // A credential that resolves now clears an earlier credential refusal;
        // a mount refusal from another cause is left for the mount path to reset.
        if (mountFailures.get(entry.serverName)?.startsWith('credential ')) mountFailures.delete(entry.serverName)
      } catch (error: unknown) {
        mountFailures.set(entry.serverName, error instanceof Error ? error.message : String(error))
        // Kept in the document so the card renders the `failed` state; reconcile
        // short-circuits on the recorded failure and never mounts it.
        entries.push(entry)
      }
    }
    entriesSeen = entries
    const plan = reconcile({
      entries,
      mounted: mountedConfigs(),
      failures: failures(),
      emptyNamespaces: notLive(),
    })

    for (const serverName of plan.unmount) await unmount(serverName)

    for (const serverConfig of plan.mount) {
      const { serverName } = serverConfig
      // A predecessor that did not confirm its cleanup may still hold a
      // process: no replacement is started beside it.
      if (cleanupBlocked.has(serverName)) continue
      // A configuration change is the operator's retry: clearing the sticky
      // refusal lets the same pass report a fresh outcome instead of the old one.
      mountFailures.delete(serverName)
      try {
        mounted.set(serverName, await runtime.mount(serverConfig))
      } catch (error: unknown) {
        if (error instanceof McpMountError && !error.cleanupConfirmed) {
          blockCleanup(serverName, 'the disposal after a refused activation did not confirm cleanup')
          continue
        }
        mountFailures.set(serverName, error instanceof Error ? error.message : String(error))
      }
    }

    refreshStatuses()
  }

  /**
   * Project liveness from the status handles, at the moment of the call.
   *
   * The cached {@link statuses} is consulted ONLY for the states no connection
   * change can alter — `disabled`, `invalid` and a sticky mount failure — and
   * never for `mounted`/`empty`, whose status handle is re-read here. `ready`
   * (a mount record exists) is not `connected`: a soft-started instance that
   * activated after a failed first attempt is reported down.
   * @param exhausted - `serverName`s whose consecutive-remount budget is spent.
   *   A down server in this list reports `remounts-exhausted`, because that is
   *   the fact that changes what the operator can do about it.
   * @returns one health record per document entry, in document order.
   */
  const healthSnapshot = (exhausted: readonly string[] = []): readonly McpHealth[] => {
    const spent = new Set(exhausted)
    return statuses.map((status): McpHealth => {
      const { serverName } = status
      // Terminal and redacted: no remount, no budget, only the reason code.
      if (cleanupBlocked.has(serverName)) return { serverName, status: 'down', reasonCode: 'cleanup-unconfirmed' }
      if (status.state === 'disabled' || status.state === 'invalid') {
        return { serverName, status: 'ignored' }
      }
      if (status.state === 'failed') {
        // The raw refusal is deliberately NOT carried: a transport error can
        // embed the full request URL and a `stdio` spawn/handshake error can
        // echo an argument-borne credential. It stays in `mountFailures`, host
        // local, and the notice carries a reason code alone.
        return {
          serverName,
          status: 'down',
          reasonCode: spent.has(serverName) ? 'remounts-exhausted' : 'mount-threw',
        }
      }
      if (isLive(mounted.get(serverName))) return { serverName, status: 'ok' }
      // Activated but not connected with tools NOW: the server died, never
      // connected (soft startup), or a foreign registration rolled its
      // generation back. The code states the observation, not a cause.
      return {
        serverName,
        status: 'down',
        reasonCode: spent.has(serverName) ? 'remounts-exhausted' : 'no-tools-after-reconnect',
      }
    })
  }

  /**
   * Reconnect down servers, then confirm the outcome in ONE shared window.
   *
   * The eviction MUST clear the sticky failure FIRST. `reconcile()`
   * short-circuits an entry with a recorded failure before it reaches
   * `plan.mount`, so without that delete the retry is a guaranteed no-op: the
   * entry is reported `failed` again and the mount loop's own
   * `mountFailures.delete` is unreachable for it. That short-circuit is exactly
   * why this path issues the delete itself instead of adding a second mount
   * implementation.
   * @param servers - the `serverName`s observed `down` this tick.
   * @returns the `serverName`s whose remount connected with tools.
   */
  const retryUnhealthy = async (servers: readonly string[]): Promise<readonly string[]> => {
    const present = new Set(context.read().servers.map(entry => entry.serverName))
    for (const serverName of [...remountAttempts.keys()]) {
      // One key, one cleanup: an entry that left the document must not hand its
      // stale budget — or a stale `since` — to a later re-added entry.
      if (!present.has(serverName)) remountAttempts.delete(serverName)
    }
    // A `failed` entry has no live mount — that is precisely the state this
    // path exists to unlock — so "retryable" is "live OR sticky failure", never
    // "live" alone. A server that is neither was never mounted and has nothing
    // to evict, one whose budget is spent must not churn again, and one whose
    // predecessor did not confirm its cleanup must never be replaced.
    const retrying = servers.filter(serverName => !cleanupBlocked.has(serverName)
      && (mounted.has(serverName) || mountFailures.has(serverName))
      && (remountAttempts.get(serverName) ?? 0) < MAX_REMOUNT_ATTEMPTS)
    if (retrying.length === 0) return []
    const remounting: string[] = []
    for (const serverName of retrying) {
      mountFailures.delete(serverName)
      // No mounted-check here: `runtime.disposeServer` returns early for an
      // unknown name, so evicting a never-mounted server is silent. An eviction
      // that did not confirm its cleanup starts no replacement and spends no
      // remount budget.
      if (!await unmount(serverName)) continue
      remountAttempts.set(serverName, (remountAttempts.get(serverName) ?? 0) + 1)
      remounting.push(serverName)
    }
    // ONE pass for every evicted server, so the whole tick's bookkeeping stays
    // in the single implementation of the mount path.
    await pass()
    if (remounting.length === 0) return []

    const recovered: string[] = []
    const deadline = Date.now() + confirmTimeoutMs
    for (;;) {
      // Never hold teardown: `dispose()` awaits this queue, so the window must
      // end the moment the manager is stopping.
      if (stopped) return recovered
      for (const serverName of remounting) {
        if (present.has(serverName) && isLive(mounted.get(serverName)) && !recovered.includes(serverName)) {
          recovered.push(serverName)
        }
      }
      const pending = remounting.filter(serverName => present.has(serverName) && !recovered.includes(serverName))
      if (pending.length === 0 || Date.now() >= deadline) break
      await delay(confirmPollMs)
    }
    for (const serverName of recovered) remountAttempts.delete(serverName)
    // Refresh the cached states with what the window actually saw, so the
    // Settings card keeps telling the truth.
    refreshStatuses()
    return recovered
  }

  return {
    reconcile() {
      if (stopped) return Promise.resolve()
      const next = tail.then(pass, pass)
      // The queue tail stays fulfilled so one failed pass cannot strand every
      // later one; the caller still observes this pass's own rejection.
      tail = next.catch(() => {})
      return next
    },
    statuses: () => statuses,
    mountedServerNames: () => [...mounted.keys()],
    healthSnapshot,
    exhaustedServerNames: () => [...remountAttempts.entries()]
      .filter(([, count]) => count >= MAX_REMOUNT_ATTEMPTS)
      .map(([serverName]) => serverName),
    retryUnhealthy(servers) {
      if (stopped) return Promise.resolve([])
      // The queue tail stays `void`; only the caller observes the recovered set.
      const next = tail.then(() => retryUnhealthy(servers), () => retryUnhealthy(servers))
      tail = next.then(() => {}, () => {})
      return next
    },
    async dispose() {
      stopped = true
      await tail.catch(() => {})
      mounted.clear()
      mountFailures.clear()
      cleanupBlocked.clear()
      remountAttempts.clear()
      statuses = []
      entriesSeen = []
      await runtime.dispose()
    },
  }
}

/**
 * Replace every credential reference in one entry with its resolved value.
 *
 * `env` and `headers` values name credentials, never secrets: the settings
 * document persists into the profile Cordis patch, a tracked file in this
 * deployment, so a value must never be written there. The credentials seam is
 * preferred; the launch environment is the documented fallback when no
 * credentials provider is mounted. A reference that resolves to nothing makes
 * the mount fail with a host-local reason instead of sending an empty header.
 *
 * @param ctx - the owning context, for the credentials seam and launch environment.
 * @param entry - one document entry, with references in `env`/`headers`.
 * @returns the same entry with literal values in `env`/`headers`.
 * @throws {Error} when a reference resolves to no value.
 */
async function resolveEntrySecrets(ctx: Context, entry: McpServerEntry): Promise<McpServerEntry> {
  // Structural, because the credentials package is a type-only dependency here.
  const credentials = ctx.get('credentials') as {
    resolve(ref: string): Promise<{ value?: string } | undefined>
  } | undefined
  const resolve = async (ref: string): Promise<string> => {
    // The credentials seam is the store; the process environment is the
    // documented fallback when no credentials provider is mounted.
    const value = credentials !== undefined
      ? (await credentials.resolve(ref))?.value
      : process.env[ref]
    if (value === undefined || value.length === 0) {
      throw new Error(`credential "${ref}" is not set`)
    }
    return value
  }
  const resolveMap = async (map: Readonly<Record<string, string>>): Promise<Record<string, string>> =>
    Object.fromEntries(await Promise.all(
      Object.entries(map).map(async ([key, ref]) => [key, await resolve(ref)] as const),
    ))
  return {
    ...entry,
    env: await resolveMap(entry.env),
    headers: await resolveMap(entry.headers),
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    // Unref'd where the runtime offers it, so a pending confirmation window can
    // never hold the process open on its own. Guarded because a timer shim that
    // returns a plain handle (some test environments) has no `unref`.
    const timer = setTimeout(resolve, ms) as unknown as { unref?: () => void }
    timer.unref?.()
  })
}
