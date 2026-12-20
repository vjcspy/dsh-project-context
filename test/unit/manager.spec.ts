/**
 * Manager lifecycle: mount, edit, disable, remove, and empty server.
 *
 * The manager is driven against a real Cordis context with a stub MCP host, so
 * scope ownership, the `serverName`-keyed mount map, the serialized passes and
 * the failure containment all run the way they do in the host. Only the
 * connection is replaced: the stub host mounts a real plugin that registers one
 * scope-owned tool, and exposes a controllable status handle and close result.
 * `@deepseek-ai/dsh-mcp-client` is proven unmocked in
 * `test/composition/mcp-mount.spec.ts`, which spawns a real MCP server over
 * stdio.
 */

import { describe, expect, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { McpCloseResult, McpConnectionStatus, McpConnectionStatusHandle } from '@deepseek-ai/dsh-mcp-client'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createMcpManager, type McpManager } from '../../src/mcp/manager.ts'
import type { McpHost } from '../../src/mcp/runtime.ts'
import type { McpManagerConfig, McpServerEntry } from '../../src/mcp/types.ts'

/** `serverName`s the stub host refuses to activate, and why. */
const refused = new Map<string, string>()

/** Every mount the stub host activated, in order. */
const accepted: string[] = []

/** A registered definition that satisfies the tool registry's own contract. */
function toolDefinition(name: string): unknown {
  return {
    name,
    description: 'probe',
    parameters: {},
    output: { schema: {}, render: () => [] },
    execute: async () => ({}),
  }
}

/** What one stub host lets a spec control. */
interface StubControls {
  /** Register the probe tool on activation; off models a server that exposes nothing. */
  readonly tools?: boolean
  /** Count every activation. */
  readonly counter?: { mounts: number }
  /** Receives the unregister handle of each activation's tool. */
  readonly held?: { unregister?: () => void }
  /** The published status; omitted derives `connected` with the live tool count. */
  readonly status?: (liveTools: number) => McpConnectionStatus
  /** The close result `dispose()` resolves with; omitted confirms closure. */
  readonly closure?: () => McpCloseResult | undefined
}

/**
 * Stub stand-in for `McpClientHost`: one real plugin per mount, registering one
 * scope-owned tool, plus a status handle and close result the spec controls.
 * @param ctx - the context the stub mounts below, as the real host does.
 * @param controls - per-host behaviour.
 * @returns a host the manager mounts through.
 */
function stubHost(ctx: Context, controls: StubControls = {}): McpHost {
  return {
    mount(config) {
      let liveTools = 0
      const fiber = ctx.plugin({
        name: 'stub-mcp-client',
        inject: ['tools'],
        apply(child: Context): void {
          const refusal = refused.get(config.serverName)
          if (refusal !== undefined) throw new Error(refusal)
          if (controls.counter !== undefined) controls.counter.mounts += 1
          if (controls.tools !== false) {
            // Registered as an effect, exactly as the real client does through
            // `syncTools`, so disposing the mount unregisters the tool.
            child.effect(() => {
              const tools = child.get('tools') as { register(definition: unknown): () => void }
              const dispose = tools.register(toolDefinition(`mcp__${config.serverName}__probe`))
              liveTools += 1
              let done = false
              const unregister = (): void => {
                if (done) return
                done = true
                liveTools -= 1
                dispose()
              }
              if (controls.held !== undefined) controls.held.unregister = unregister
              return unregister
            }, 'stub-mcp-client.tools')
          }
          accepted.push(config.serverName)
        },
      } as never)
      const status: McpConnectionStatusHandle = {
        current: () => controls.status?.(liveTools) ?? { state: 'connected', toolCount: liveTools, connectedAt: 0 },
        closure: () => controls.closure?.() ?? { closeConfirmed: true },
        onChange: () => () => {},
        registers: () => false,
      }
      return {
        ready: fiber.await().then(() => status),
        dispose: async () => {
          await fiber.dispose()
          return controls.closure?.()
        },
      }
    },
  }
}

/**
 * Boot a host with the real tool registry, its native root and the prompt
 * registry. Since rc.4 the prompt registry injects `sessionProjections`, which
 * injects `sessionData`, so both come first; without them `tools` never
 * activates.
 */
async function bootHost(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  // The default logger service prints every contained failure; the suite
  // asserts on reported state instead.
  const host = ctx as unknown as { logger: Record<string, unknown> }
  host.logger = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }
  return ctx
}

/** One entry with every field the schema resolves present. */
function entry(overrides: Partial<McpServerEntry> & { serverName: string }): McpServerEntry {
  return {
    id: overrides.serverName,
    enabled: true,
    transport: 'stdio',
    command: 'echo',
    args: [],
    env: {},
    headers: {},
    cwd: '',
    url: '',
    toolCallTimeoutMs: 60_000,
    maxInstructionBytes: 0,
    ...overrides,
  }
}

function managerFor(ctx: Context, document: McpManagerConfig): McpManager {
  return createMcpManager({
    ctx,
    read: () => document,
    log: { warn: () => {} },
    host: stubHost(ctx),
  })
}

/**
 * Live tool names an Agent in this host would see.
 *
 * Read through a scope key, exactly as an Agent's own view does: rc.4's
 * `getAll` lists the entries of the root that scope selects, here the native
 * root, which offers every registration the scope sees.
 */
function scopedToolNames(ctx: Context): string[] {
  // Non-null: every caller boots the real `ToolRuntime`, and a missing registry
  // is a broken fixture rather than a state this spec is asserting about.
  const tools = ctx.get('tools') as { getAll(scope?: object): readonly { name: string }[] }
  const key = { probe: true }
  createScope(ctx, key)
  return tools.getAll(key).map(tool => tool.name)
}

describe('MCP manager', () => {
  test('mounts an enabled server, unmounts a disabled one, and removes on demand', async () => {
    const ctx = await bootHost()
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = managerFor(ctx, document)

    await manager.reconcile()
    expect(scopedToolNames(ctx)).toEqual(['mcp__alpha__probe'])
    expect(manager.mountedServerNames()).toEqual(['alpha'])
    expect(manager.statuses().map(status => status.state)).toEqual(['mounted'])

    document.servers = [entry({ serverName: 'alpha', enabled: false })]
    await manager.reconcile()
    expect(scopedToolNames(ctx)).toEqual([])
    expect(manager.mountedServerNames()).toEqual([])
    expect(manager.statuses().map(status => status.state)).toEqual(['disabled'])

    document.servers = []
    await manager.reconcile()
    expect(manager.statuses()).toEqual([])
    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('re-mounts only the server whose connection fields changed', async () => {
    accepted.length = 0
    const ctx = await bootHost()
    const document: { servers: McpServerEntry[] } = {
      servers: [entry({ serverName: 'alpha' }), entry({ serverName: 'beta' })],
    }
    const manager = managerFor(ctx, document)

    await manager.reconcile()
    expect(accepted).toEqual(['alpha', 'beta'])
    expect(scopedToolNames(ctx).sort()).toEqual(['mcp__alpha__probe', 'mcp__beta__probe'])

    // A repeated pass over an unchanged document mounts nothing again.
    await manager.reconcile()
    expect(accepted).toEqual(['alpha', 'beta'])

    // Editing one server's command remounts exactly that server.
    document.servers = [entry({ serverName: 'alpha', command: '/bin/other' }), entry({ serverName: 'beta' })]
    await manager.reconcile()
    expect(accepted).toEqual(['alpha', 'beta', 'alpha'])
    expect(scopedToolNames(ctx).sort()).toEqual(['mcp__alpha__probe', 'mcp__beta__probe'])

    await manager.dispose()
    expect(scopedToolNames(ctx)).toEqual([])
    await ctx.fiber.dispose()
  })

  test('an unusable server fails alone and the healthy one stays mounted', async () => {
    const ctx = await bootHost()
    refused.set('broken', 'stub-mcp-client(broken): cannot spawn /nonexistent')
    const document: { servers: McpServerEntry[] } = {
      servers: [entry({ serverName: 'broken' }), entry({ serverName: 'fine' })],
    }
    const manager = managerFor(ctx, document)

    try {
      await manager.reconcile()
      expect(scopedToolNames(ctx)).toEqual(['mcp__fine__probe'])
      const statuses = manager.statuses()
      expect(statuses[0]?.state).toBe('failed')
      expect(statuses[0]?.reason).toContain('cannot spawn')
      expect(statuses[1]?.state).toBe('mounted')
      expect(manager.mountedServerNames()).toEqual(['fine'])
    } finally {
      refused.clear()
      await manager.dispose()
      await ctx.fiber.dispose()
    }
  })

  test('a mounted server whose namespace stays empty is reported as empty, not as working', async () => {
    const ctx = await bootHost()
    // A server that connected but registered no tool: the silent-failure
    // symptom `failOnStartupError: false` and a rolled-back generation share.
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: stubHost(ctx, { tools: false }),
    })

    await manager.reconcile()
    expect(manager.mountedServerNames()).toEqual(['alpha'])
    expect(manager.statuses()[0]?.state).toBe('empty')
    expect(scopedToolNames(ctx)).toEqual([])

    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('mounts nothing when the document has no servers', async () => {
    accepted.length = 0
    const ctx = await bootHost()
    const manager = managerFor(ctx, { servers: [] })
    await manager.reconcile()
    expect(manager.mountedServerNames()).toEqual([])
    expect(manager.statuses()).toEqual([])
    expect(accepted).toEqual([])
    await manager.dispose()
    await ctx.fiber.dispose()
  })
})

/**
 * A stub host whose tool registration is switched off, so a mount succeeds
 * but the namespace stays empty — the shape of a server that connected and
 * exposes nothing, and of a remount that did not heal anything.
 * @param ctx - the context the stub mounts below.
 * @param counter - mutable mount counter the spec asserts against.
 * @returns a host shaped like `McpClientHost`.
 */
function silentHost(ctx: Context, counter: { mounts: number }): McpHost {
  return stubHost(ctx, { tools: false, counter })
}

/** Retry-window timings used by these cases: real, but 10× faster than production. */
const FAST_RETRY = { confirmTimeoutMs: 400, confirmPollMs: 50 } as const

describe('tick-time health projection', () => {
  test('a mounted server whose tools disappear from the registry is down with no commit', async () => {
    const ctx = await bootHost()
    // The C1 shape: the server connected once and died later. The document is
    // never touched, so `pass()` never runs again and the cached `statuses`
    // keeps saying `mounted` forever.
    const held: { unregister?: () => void } = {}
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: stubHost(ctx, { held }),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    expect(manager.statuses().map(status => status.state)).toEqual(['mounted'])
    expect(manager.healthSnapshot()).toEqual([{ serverName: 'alpha', status: 'ok' }])

    // The connection dies: its tools go, the document and the cache do not.
    held.unregister?.()
    expect(manager.statuses().map(status => status.state)).toEqual(['mounted'])
    expect(manager.healthSnapshot()).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])

    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('a soft-started server is ready but not connected, and health says so', async () => {
    const ctx = await bootHost()
    // `failOnStartupError: false`: activation finishes after a failed first
    // attempt and the instance keeps reconnecting in the background.
    const link: { status: McpConnectionStatus } = {
      status: { state: 'reconnecting', attempt: 1, maxAttempts: Number.MAX_SAFE_INTEGER, nextRetryAtMs: 0, lastError: 'ECONNREFUSED' },
    }
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: stubHost(ctx, { tools: false, status: () => link.status }),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    // Ready: the instance activated and holds its mount…
    expect(manager.mountedServerNames()).toEqual(['alpha'])
    // …but it is not connected, so neither the card nor the health projection
    // may report it working.
    expect(manager.statuses().map(status => status.state)).toEqual(['empty'])
    expect(manager.healthSnapshot()).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])

    // The background reconnect lands: the handle is read live, with no pass.
    link.status = { state: 'connected', toolCount: 2, connectedAt: Date.now() }
    expect(manager.healthSnapshot()).toEqual([{ serverName: 'alpha', status: 'ok' }])

    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('the tri-state maps the structural states to ignored and a mount failure to mount-threw', async () => {
    const ctx = await bootHost()
    refused.set('broken', 'stub-mcp-client(broken): cannot spawn /nonexistent')
    const document: { servers: McpServerEntry[] } = {
      servers: [
        entry({ serverName: 'off', enabled: false }),
        entry({ serverName: 'broken' }),
        entry({ serverName: 'fine' }),
      ],
    }
    const manager = managerFor(ctx, document)

    try {
      await manager.reconcile()
      expect(manager.statuses().map(status => status.state))
        .toEqual(['disabled', 'failed', 'mounted'])
      expect(manager.healthSnapshot()).toEqual([
        { serverName: 'off', status: 'ignored' },
        { serverName: 'broken', status: 'down', reasonCode: 'mount-threw' },
        { serverName: 'fine', status: 'ok' },
      ])
      // The raw refusal is host-local: it must not be projected at all.
      expect(JSON.stringify(manager.healthSnapshot())).not.toContain('cannot spawn')
    } finally {
      refused.clear()
      await manager.dispose()
      await ctx.fiber.dispose()
    }
  })

  test('an exhausted server is labelled remounts-exhausted', async () => {
    const ctx = await bootHost()
    const counter = { mounts: 0 }
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: silentHost(ctx, counter),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    expect(manager.healthSnapshot()).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])

    for (let attempt = 0; attempt < 5; attempt += 1) await manager.retryUnhealthy(['alpha'])
    expect(manager.exhaustedServerNames()).toEqual(['alpha'])
    expect(manager.healthSnapshot(manager.exhaustedServerNames())).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'remounts-exhausted' },
    ])

    await manager.dispose()
    await ctx.fiber.dispose()
  })
})

describe('retryUnhealthy', () => {
  test('clears the sticky failure FIRST, so the following pass reaches the mount instead of short-circuiting', async () => {
    const ctx = await bootHost()
    refused.set('flaky', 'stub-mcp-client(flaky): cannot spawn /nonexistent')
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'flaky' })] }
    const manager = managerFor(ctx, document)

    try {
      await manager.reconcile()
      expect(manager.statuses().map(status => status.state)).toEqual(['failed'])
      expect(manager.mountedServerNames()).toEqual([])

      // The operator fixes the server; the sticky failure is still recorded, so
      // only the retry path can unlock it.
      refused.delete('flaky')
      accepted.length = 0
      const recovered = await manager.retryUnhealthy(['flaky'])

      expect(accepted).toEqual(['flaky'])
      expect(recovered).toEqual(['flaky'])
      expect(manager.statuses().map(status => status.state)).toEqual(['mounted'])
      expect(manager.healthSnapshot()).toEqual([{ serverName: 'flaky', status: 'ok' }])
    } finally {
      refused.clear()
      await manager.dispose()
      await ctx.fiber.dispose()
    }
  })

  test('the budget stops at 5 consecutive remounts and a healthy tick resets it', async () => {
    const ctx = await bootHost()
    const counter = { mounts: 0 }
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: silentHost(ctx, counter),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    expect(manager.statuses().map(status => status.state)).toEqual(['empty'])

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const recovered = await manager.retryUnhealthy(['alpha'])
      expect(recovered).toEqual([])
    }
    expect(counter.mounts).toBe(6) // one initial mount plus five remounts
    expect(manager.exhaustedServerNames()).toEqual(['alpha'])
    expect(manager.healthSnapshot(manager.exhaustedServerNames())).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'remounts-exhausted' },
    ])

    // Spent: the retry is a no-op and the churn stops.
    await manager.retryUnhealthy(['alpha'])
    expect(counter.mounts).toBe(6)

    // A healthy observation resets the counter, so the next outage gets a fresh
    // budget. Observed here by removing the entry, which is the other reset.
    document.servers = []
    await manager.reconcile()
    await manager.retryUnhealthy([])
    expect(manager.exhaustedServerNames()).toEqual([])

    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('ONE shared confirmation window per tick, not one per server', async () => {
    const ctx = await bootHost()
    const counter = { mounts: 0 }
    const document: { servers: McpServerEntry[] } = {
      // Unrelated healthy entries are required: on a single-entry document the
      // "one window" claim would hold trivially.
      servers: [
        entry({ serverName: 'dead-a' }),
        entry({ serverName: 'dead-b' }),
        entry({ serverName: 'dead-c' }),
      ],
    }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: silentHost(ctx, counter),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    counter.mounts = 0

    const started = Date.now()
    const recovered = await manager.retryUnhealthy(['dead-a', 'dead-b', 'dead-c'])
    const elapsed = Date.now() - started

    expect(recovered).toEqual([])
    // Three remounts, one window: `N × 400 ms` would be the failure.
    expect(counter.mounts).toBe(3)
    expect(elapsed).toBeGreaterThanOrEqual(FAST_RETRY.confirmTimeoutMs)
    expect(elapsed).toBeLessThan(FAST_RETRY.confirmTimeoutMs * 2)

    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('the confirmation window aborts as soon as dispose() sets stopped', async () => {
    const ctx = await bootHost()
    const counter = { mounts: 0 }
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: silentHost(ctx, counter),
      // Deliberately long: only the abort can end this window early.
      retry: { confirmTimeoutMs: 60_000, confirmPollMs: 25 },
    })

    await manager.reconcile()
    const retrying = manager.retryUnhealthy(['alpha'])
    // Let the remount land and the window start before teardown.
    await new Promise(resolve => setTimeout(resolve, 100))

    const started = Date.now()
    await manager.dispose()
    await retrying
    expect(Date.now() - started).toBeLessThan(5_000)

    await ctx.fiber.dispose()
  })

  test('retryUnhealthy is serialized behind an in-flight reconcile', async () => {
    const ctx = await bootHost()
    const counter = { mounts: 0 }
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: silentHost(ctx, counter),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    counter.mounts = 0

    // Both enter the queue in the same turn; the queue must run them one at a
    // time, so the retry's remount cannot interleave with the pass's mount.
    const pass = manager.reconcile()
    const retry = manager.retryUnhealthy(['alpha'])
    await Promise.all([pass, retry])
    // A silent remount plus nothing else: the second pass over an unchanged
    // document mounts nothing.
    expect(counter.mounts).toBe(1)

    await manager.dispose()
    await ctx.fiber.dispose()
  })

  test('an unconfirmed cleanup blocks the replacement and reports down without spending the remount budget', async () => {
    const ctx = await bootHost()
    const counter = { mounts: 0 }
    const closure: { result?: McpCloseResult } = {}
    const document: { servers: McpServerEntry[] } = { servers: [entry({ serverName: 'alpha' })] }
    const manager = createMcpManager({
      ctx,
      read: () => document,
      log: { warn: () => {} },
      host: stubHost(ctx, { tools: false, counter, closure: () => closure.result }),
      retry: FAST_RETRY,
    })

    await manager.reconcile()
    expect(counter.mounts).toBe(1)

    // The evicted instance does not confirm its transport closure: a new
    // instance started beside it could leave two processes for one server.
    closure.result = { closeConfirmed: false }
    expect(await manager.retryUnhealthy(['alpha'])).toEqual([])
    expect(counter.mounts).toBe(1)
    expect(manager.mountedServerNames()).toEqual([])
    expect(manager.exhaustedServerNames()).toEqual([])
    expect(manager.healthSnapshot()).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'cleanup-unconfirmed' },
    ])

    // Terminal: neither a later tick nor a settings edit starts a replacement.
    await manager.retryUnhealthy(['alpha'])
    document.servers = [entry({ serverName: 'alpha', command: '/bin/other' })]
    await manager.reconcile()
    expect(counter.mounts).toBe(1)
    expect(manager.exhaustedServerNames()).toEqual([])
    expect(manager.healthSnapshot()).toEqual([
      { serverName: 'alpha', status: 'down', reasonCode: 'cleanup-unconfirmed' },
    ])

    await manager.dispose()
    await ctx.fiber.dispose()
  })
})
