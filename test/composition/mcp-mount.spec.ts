/**
 * Real-composition proof of the mount path.
 *
 * The manager's own spec drives a stub client, so it proves the reconcile
 * decision and nothing about the connection. This spec is the other half: the
 * plugin's real MCP manager mounts the REAL `@deepseek-ai/dsh-mcp-client`
 * against a REAL MCP server over stdio, in the real service composition, and
 * the assertion is a tool-registry observation rather than a log line — a
 * mount that "succeeded" is not evidence that a server answers.
 *
 * The fixture is `test/fixtures/mcp-server.ts`, spawned as a child process.
 */

import { afterEach, describe, expect, test } from 'vitest'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { createMcpManager, type McpManager } from '../../src/mcp/manager.ts'
import type { McpServerEntry } from '../../src/mcp/types.ts'

/** The fixture server's own absolute path; Node strips its types at spawn. */
const FIXTURE = fileURLToPath(new URL('../fixtures/mcp-server.ts', import.meta.url))

/** The package root: bare specifiers of an inline server script resolve from here. */
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** The server namespace this spec mounts under. */
const SERVER_NAME = 'fixture'

/** How long the fixture may take to spawn, connect and list its tools. */
const READY_TIMEOUT_MS = 20_000

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** Which root tool registry the composition selects. */
type RootKind = 'native' | 'ptc' | 'none'

/** A booted composition and the Agent-shaped scope key its registry is read through. */
interface BootedHost {
  readonly ctx: Context
  /** The scope key an Agent's own view reads the registry through. */
  readonly agent: object
  /** Every `logger.error` line, so a rejected generation's report can be asserted. */
  readonly errors: string[]
  /** The PTC root, when the composition selected one. */
  readonly ptc?: PtcToolRegistry
}

/**
 * Boot the real tool registry, prompt registry, the selected root and a live
 * Agent-shaped scope. Since rc.4 the prompt registry injects
 * `sessionProjections`, which injects `sessionData`, so both come first.
 * @param root - which root tool registry to select; `none` selects none.
 * @returns the booted composition.
 */
async function bootHost(root: RootKind = 'native'): Promise<BootedHost> {
  const ctx = new Context()
  const errors: string[] = []
  const host = ctx as unknown as { logger: Record<string, unknown> }
  host.logger = { warn: () => {}, error: (message: unknown) => { errors.push(String(message)) }, info: () => {}, debug: () => {} }
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  let ptc: PtcToolRegistry | undefined
  if (root === 'native') await ctx.plugin(NativeToolRegistry)
  if (root === 'ptc') {
    ptc = new PtcToolRegistry(ctx, { name: 'run_code' })
    ptc.mountRoot()
  }
  cleanups.push(async () => { await ctx.fiber.dispose() })
  // The registry is read through an Agent-shaped scope key, the view an Agent's
  // own model step declares.
  const agent = { observer: true }
  const probe = createScope(ctx, agent)
  cleanups.push(async () => { await probe.dispose() })
  return { ctx, agent, errors, ...ptc === undefined ? {} : { ptc } }
}

/** Live tool names one Agent's model step would declare. */
function visibleTools(ctx: Context, agent: object): string[] {
  return ctx.tools.getAll(agent).map(tool => tool.name)
}

/** One enabled stdio entry pointing at the fixture server. */
function fixtureEntry(overrides: Partial<McpServerEntry> = {}): McpServerEntry {
  return {
    id: 'fixture',
    serverName: SERVER_NAME,
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [FIXTURE],
    env: {},
    headers: {},
    cwd: '',
    url: '',
    toolCallTimeoutMs: 20_000,
    maxInstructionBytes: 0,
    ...overrides,
  }
}

/** Poll until the predicate holds, or fail with what was observed. */
async function waitFor(ctx: Context, agent: object, predicate: (names: string[]) => boolean): Promise<string[]> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let names = visibleTools(ctx, agent)
  while (Date.now() < deadline) {
    if (predicate(names)) return names
    await new Promise(resolve => setTimeout(resolve, 100))
    names = visibleTools(ctx, agent)
  }
  return names
}

test('mounts a real stdio MCP server and observes its tool in the registry', async () => {
  const { ctx, agent } = await bootHost()
  const document = { servers: [fixtureEntry()] }
  const manager: McpManager = createMcpManager({ ctx, read: () => document, log: { warn: () => {} } })
  cleanups.push(async () => { await manager.dispose() })

  await manager.reconcile()
  expect(manager.mountedServerNames()).toEqual([SERVER_NAME])

  // The assertion is the registry, matched on the `mcp__<serverName>__` PREFIX:
  // a public tool name is hash-suffixed whenever the joined name is too long or
  // needs character rewriting, so an equality against a full name would be
  // wrong even when the mount worked.
  const names = await waitFor(ctx, agent, current => current.some(name => name.startsWith(`mcp__${SERVER_NAME}__`)))
  expect(names.filter(name => name.startsWith(`mcp__${SERVER_NAME}__`))).toEqual([`mcp__${SERVER_NAME}__fixture_echo`])
  expect(manager.statuses().map(status => status.state)).toEqual(['mounted'])
})

test('disposing the manager unregisters the server tools and stops its process', async () => {
  const { ctx, agent } = await bootHost()
  const document = { servers: [fixtureEntry()] }
  const manager = createMcpManager({ ctx, read: () => document, log: { warn: () => {} } })

  await manager.reconcile()
  const names = await waitFor(ctx, agent, current => current.some(name => name.startsWith(`mcp__${SERVER_NAME}__`)))
  expect(names).toContain(`mcp__${SERVER_NAME}__fixture_echo`)

  await manager.dispose()
  expect(visibleTools(ctx, agent).filter(name => name.startsWith(`mcp__${SERVER_NAME}__`))).toEqual([])
  expect(manager.mountedServerNames()).toEqual([])
})

test('an unreachable server mounts nothing and leaves no tool behind', async () => {
  const { ctx, agent } = await bootHost()
  // A command that cannot start: the MCP client's `failOnStartupError` default
  // keeps the mount, so the observable is the empty namespace, not a throw.
  const document = {
    servers: [fixtureEntry({ serverName: 'unreachable', command: '/nonexistent/mcp-server-binary' })],
  }
  const manager = createMcpManager({ ctx, read: () => document, log: { warn: () => {} } })
  cleanups.push(async () => { await manager.dispose() })

  await manager.reconcile()
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(visibleTools(ctx, agent).filter(name => name.startsWith('mcp__unreachable__'))).toEqual([])
})

/**
 * A definition registered by someone else, shaped to satisfy the registry's
 * own contract.
 * @param name - the public tool name it occupies.
 * @returns the foreign definition, compared later by identity.
 */
function foreignDefinition(name: string): ToolDefinition {
  return {
    name,
    description: 'foreign',
    parameters: {},
    output: { schema: {}, render: () => [] },
    execute: async () => ({}),
  } as unknown as ToolDefinition
}

/**
 * One stdio entry for an inline two-tool MCP server (`first_tool`, then
 * `second_tool`), started with Node's module eval so the shared fixture file
 * stays untouched.
 * @param serverName - the namespace to mount it under.
 * @returns the entry.
 */
function twoToolEntry(serverName: string): McpServerEntry {
  const script = [
    "import { McpServer } from '@modelcontextprotocol/server'",
    "import { serveStdio } from '@modelcontextprotocol/server/stdio'",
    "import { z } from 'zod'",
    'serveStdio(() => {',
    "  const server = new McpServer({ name: 'two-tool-fixture', version: '1.0.0' }, { capabilities: { tools: { listChanged: false } } })",
    "  for (const name of ['first_tool', 'second_tool']) {",
    "    server.registerTool(name, { description: name, inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: name }] }))",
    '  }',
    '  return server',
    '})',
  ].join('\n')
  return fixtureEntry({ id: serverName, serverName, args: ['--input-type=module', '-e', script], cwd: PACKAGE_ROOT })
}

/** The fixture tool's public name under one namespace. */
function echoOf(serverName: string): string {
  return `mcp__${serverName}__fixture_echo`
}

/** The log line `mcp-client` writes when a generation's registration is refused. */
const REGISTRATION_FAILED = 'tool registration failed, no tools registered'

describe('the collision bar: registration refuses a foreign definition in the namespace', () => {
  test('(a) a unique fixture tool registers and health is ok', async () => {
    const { ctx, agent } = await bootHost('native')
    const manager = createMcpManager({ ctx, read: () => ({ servers: [fixtureEntry()] }), log: { warn: () => {} } })
    cleanups.push(async () => { await manager.dispose() })

    await manager.reconcile()
    expect(visibleTools(ctx, agent)).toContain(echoOf(SERVER_NAME))
    expect(manager.healthSnapshot()).toEqual([{ serverName: SERVER_NAME, status: 'ok' }])
  })

  test('(b) a foreign registration rejects the generation, survives, and the server is down', async () => {
    const { ctx, agent, errors } = await bootHost('native')
    const foreign = foreignDefinition(echoOf(SERVER_NAME))
    const unregister = ctx.tools.register(foreign)
    cleanups.push(async () => { unregister() })
    const manager = createMcpManager({ ctx, read: () => ({ servers: [fixtureEntry()] }), log: { warn: () => {} } })
    cleanups.push(async () => { await manager.dispose() })

    await manager.reconcile()
    expect(ctx.tools.get(echoOf(SERVER_NAME), agent)).toBe(foreign)
    expect(visibleTools(ctx, agent).filter(name => name.startsWith(`mcp__${SERVER_NAME}__`))).toEqual([echoOf(SERVER_NAME)])
    expect(manager.healthSnapshot()).toEqual([
      { serverName: SERVER_NAME, status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])
    expect(errors.some(line => line.includes(REGISTRATION_FAILED))).toBe(true)
  })

  test('(c) under a PTC root the same outcomes hold while only run_code is listed', async () => {
    const { ctx, agent, errors, ptc } = await bootHost('ptc')
    const foreign = foreignDefinition(echoOf('taken'))
    const unregister = ctx.tools.register(foreign)
    cleanups.push(async () => { unregister() })
    const document = { servers: [fixtureEntry(), fixtureEntry({ id: 'taken', serverName: 'taken' })] }
    const manager = createMcpManager({ ctx, read: () => document, log: { warn: () => {} } })
    cleanups.push(async () => { await manager.dispose() })

    await manager.reconcile()
    expect(visibleTools(ctx, agent)).toEqual(['run_code'])
    const bindings = ptc?.bindings(agent) ?? []
    expect(bindings.map(binding => binding.name)).toContain(echoOf(SERVER_NAME))
    expect(bindings.find(binding => binding.name === echoOf('taken'))).toBe(foreign)
    expect(manager.healthSnapshot()).toEqual([
      { serverName: SERVER_NAME, status: 'ok' },
      { serverName: 'taken', status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])
    expect(errors.some(line => line.includes('mcp-client(taken)') && line.includes(REGISTRATION_FAILED))).toBe(true)
  })

  test('(d) with no root the same outcomes hold while getAll is unavailable', async () => {
    const { ctx, agent, errors } = await bootHost('none')
    const foreign = foreignDefinition(echoOf('taken'))
    const unregister = ctx.tools.register(foreign)
    cleanups.push(async () => { unregister() })
    const document = { servers: [fixtureEntry(), fixtureEntry({ id: 'taken', serverName: 'taken' })] }
    const manager = createMcpManager({ ctx, read: () => document, log: { warn: () => {} } })
    cleanups.push(async () => { await manager.dispose() })

    await manager.reconcile()
    expect(() => ctx.tools.getAll(agent)).toThrow(expect.objectContaining({ name: 'ToolRegistryUnavailableError' }))
    expect(manager.healthSnapshot()).toEqual([
      { serverName: SERVER_NAME, status: 'ok' },
      { serverName: 'taken', status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])
    expect(errors.some(line => line.includes('mcp-client(taken)') && line.includes(REGISTRATION_FAILED))).toBe(true)

    // Selecting a root afterwards shows what registration kept: the fixture
    // tool, and the foreign definition by identity.
    await ctx.plugin(NativeToolRegistry)
    expect(visibleTools(ctx, agent)).toContain(echoOf(SERVER_NAME))
    expect(ctx.tools.get(echoOf('taken'), agent)).toBe(foreign)
  })

  test('(e) a two-tool generation whose second tool collides registers neither and keeps the foreign one', async () => {
    const { ctx, agent, errors } = await bootHost('native')
    const foreign = foreignDefinition('mcp__twotool__second_tool')
    const unregister = ctx.tools.register(foreign)
    cleanups.push(async () => { unregister() })
    const manager = createMcpManager({ ctx, read: () => ({ servers: [twoToolEntry('twotool')] }), log: { warn: () => {} } })
    cleanups.push(async () => { await manager.dispose() })

    await manager.reconcile()
    expect(visibleTools(ctx, agent).filter(name => name.startsWith('mcp__twotool__'))).toEqual(['mcp__twotool__second_tool'])
    expect(ctx.tools.get('mcp__twotool__first_tool', agent)).toBeUndefined()
    expect(ctx.tools.get('mcp__twotool__second_tool', agent)).toBe(foreign)
    expect(manager.healthSnapshot()).toEqual([
      { serverName: 'twotool', status: 'down', reasonCode: 'no-tools-after-reconnect' },
    ])
    expect(errors.some(line => line.includes('mcp-client(twotool)') && line.includes(REGISTRATION_FAILED))).toBe(true)
  })
})
