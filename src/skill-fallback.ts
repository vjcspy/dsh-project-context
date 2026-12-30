/**
 * Finds one skill by its exact name in the project's own skill folders.
 *
 * The files are read by the first-party `FileSystemSkillProvider`, so a file is
 * accepted here exactly when it would be accepted in `.agents/skills`. The
 * provider is constructed for one lookup and never registered: registering it
 * would list every one of these skills in the model's catalog.
 *
 * The provider sees the filesystem only through {@link projectView}, which
 * refuses single `*.md` files, targets outside the project and files above the
 * byte budget BEFORE a file is opened.
 *
 * @module dsh-project-context/skill-fallback
 */

import { basename, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SkillDefinition } from '@deepseek-ai/dsh-skill'
import { isModelInvocable, isSkillName } from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Config } from './types.ts'

/** Skill folders searched when the entry configures none, relative to the project root. */
export const DEFAULT_SKILL_FALLBACK_DIRS: readonly string[] = ['agent/skills']

/** Longest time one fallback may add to a `skill` call, in milliseconds. */
export const SKILL_FALLBACK_TIMEOUT_MS = 5_000

/** Bytes one lookup may read, discovery and the final load together. */
const MAX_LOOKUP_BYTES = 16 * 1024 * 1024

const SKILL_FILE = 'SKILL.md'

/** The filesystem operations the provider's scan uses. */
type SkillFiles = Pick<FileSystem, 'resolve' | 'processPath' | 'stat' | 'listDir' | 'readText'>

/** One lookup: what to find, and where. */
export interface SkillFallbackRequest {
  /** Exact skill name. */
  readonly name: string
  /** Absolute project root; nothing outside its real path is read. */
  readonly projectRoot: string
  /** Skill folders relative to {@link projectRoot}. */
  readonly dirs: readonly string[]
  /** Ends the lookup early; the promise then rejects with the signal's reason. */
  readonly signal: AbortSignal
}

/**
 * Outcome of one lookup. `reason` explains a name that was found or could not be
 * decided; it is absent when no skill has that name.
 */
export interface SkillFallbackResult {
  readonly skill?: SkillDefinition
  readonly reason?: string
}

/**
 * Validate and default `skillFallbackDirs`. Fails loud at plugin load, like the
 * resource bounds: a folder outside the project is a deployment error.
 * @param config - the plugin entry configuration.
 * @returns the configured folders, relative to the project root.
 * @throws when an entry is not a relative path inside the project.
 */
export function resolveSkillFallbackDirs(config: Config): readonly string[] {
  const dirs: unknown = config.skillFallbackDirs ?? DEFAULT_SKILL_FALLBACK_DIRS
  if (!Array.isArray(dirs)) {
    throw new Error(`dsh-project-context: \`skillFallbackDirs\` must be a list of folders, got ${String(dirs)}`)
  }
  return dirs.map((dir: unknown) => {
    if (typeof dir !== 'string' || dir.length === 0 || isAbsolute(dir) || dir.split(/[\\/]/).includes('..')) {
      throw new Error(`dsh-project-context: \`skillFallbackDirs\` entries must be relative paths without "..", got ${JSON.stringify(dir)}`)
    }
    return dir
  })
}

/**
 * The skill name a call asks the `skill` tool for.
 * @param exec - the tool call about to run.
 * @returns the name, or undefined for another tool and for a name the tool
 *   rejects before it looks anything up.
 */
export function requestedSkillName(exec: ToolExecution): string | undefined {
  if (exec.name !== 'skill') return undefined
  const name = (exec.arguments as { name?: unknown } | undefined)?.name
  return typeof name === 'string' && isSkillName(name) ? name : undefined
}

/**
 * Find the one model-invocable skill with this exact name.
 *
 * A duplicate name, a folder that could not be read and an exhausted byte budget
 * are all "no match": uniqueness is not established in any of them.
 * @param ctx - context that owns the short-lived reader scope.
 * @param fs - the filesystem the folders are read through.
 * @param request - the name, the project and the cancellation signal.
 * @returns the loaded skill, or why there is none.
 * @throws the signal's reason on abort, and unexpected filesystem failures.
 */
export async function findProjectSkill(
  ctx: Context,
  fs: FileSystem,
  request: SkillFallbackRequest,
): Promise<SkillFallbackResult> {
  const { signal } = request
  signal.throwIfAborted()
  // Raced because a filesystem may not observe the signal. An abandoned lookup
  // still disposes its own scope when it settles.
  return Promise.race([
    lookup(ctx, fs, request),
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
    }),
  ])
}

async function lookup(
  ctx: Context,
  fs: FileSystem,
  { name, projectRoot, dirs, signal }: SkillFallbackRequest,
): Promise<SkillFallbackResult> {
  const view = await projectView(fs, projectRoot, signal)
  const folders = await skillFolders(view, projectRoot, dirs, signal)
  if (folders.length === 0) return {}

  let provider!: FileSystemSkillProvider
  const scope = ctx.isolate('fs').plugin({
    name: 'dsh-project-context.skillFallback',
    apply(readerCtx: Context) {
      readerCtx.provide('fs', view)
      provider = new FileSystemSkillProvider(readerCtx, { signal, invalidate() {} }, {
        providerName: 'dsh-project-context',
        includeDefaultRoots: false,
        watch: false,
        customSkillDirs: folders,
      })
      readerCtx.effect(() => () => provider.dispose(), 'dsh-project-context.skillFallbackReader()')
    },
  })
  try {
    await scope
    const listed = await provider.list({ signal })
    // An array is the provider's shorthand for a complete discovery.
    if (!Array.isArray(listed)) return { reason: 'the skill folders could not be read completely' }
    const matches = listed.filter(candidate => candidate.name === name)
    const [match] = matches
    if (match === undefined) return {}
    if (matches.length > 1) {
      return { reason: `the name is not unique: ${matches.map(candidate => candidate.path).join(', ')}` }
    }
    // `get` reads the file again, so the checks are on the text that is delivered.
    const skill = await provider.get(match, { signal })
    if (skill?.name !== name) return { reason: `${String(match.path)} changed during the lookup` }
    if (!isModelInvocable(skill)) return { reason: `${String(match.path)} disables model invocation` }
    return { skill }
  } finally {
    await scope.dispose()
  }
}

/**
 * Restrict a filesystem to skill bundles inside one project.
 *
 * - `listDir` returns directories only, so a single `*.md` file is never seen.
 * - `resolve` reports a target as absent when its real path leaves the project,
 *   or when a `SKILL.md` is a link to a file with another name.
 * - `readText` checks the size against the remaining budget before it opens the
 *   file. A file whose size is unknown cannot be checked and is refused.
 */
async function projectView(fs: FileSystem, projectRoot: string, signal: AbortSignal): Promise<SkillFiles> {
  const root = await fs.resolve(projectRoot, { signal })
  let remainingBytes = MAX_LOOKUP_BYTES
  return {
    async resolve(path, options) {
      const target = await fs.resolve(path, options)
      const isRenamedSkillFile = basename(path) === SKILL_FILE && basename(fs.processPath(target)) !== SKILL_FILE
      if (!fs.contains(root, target) || isRenamedSkillFile) {
        throw Object.assign(new Error(`${path} is not a skill of this project`), { code: 'ENOENT' })
      }
      return target
    },
    processPath: target => fs.processPath(target),
    stat: (target, readSignal) => fs.stat(target, readSignal),
    async listDir(target, readSignal) {
      const entries = await fs.listDir(target, readSignal)
      return entries.filter(entry => entry.type === 'directory')
    },
    async readText(target, readSignal) {
      const size = (await fs.stat(target, readSignal))?.size
      if (size === undefined || size > remainingBytes) {
        throw new Error(`${target.displayPath} (${String(size)} bytes) exceeds the ${String(remainingBytes)} bytes left for this lookup`)
      }
      remainingBytes -= size
      return fs.readText(target, readSignal)
    },
  }
}

/** Each configured folder and the directories directly in it, as absolute paths. */
async function skillFolders(
  view: SkillFiles,
  projectRoot: string,
  dirs: readonly string[],
  signal: AbortSignal,
): Promise<string[]> {
  const folders = new Set<string>()
  for (const dir of dirs) {
    const path = join(projectRoot, dir)
    let owners
    try {
      owners = await view.listDir(await view.resolve(path, { signal }), signal)
    } catch (error: unknown) {
      if (isAbsent(error)) continue
      throw error
    }
    folders.add(path)
    for (const owner of owners) folders.add(join(path, owner.name))
  }
  return [...folders]
}

/** Whether a filesystem error says that the path does not exist. */
function isAbsent(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'FS_NOT_FOUND' || code === 'FS_NOT_DIRECTORY'
}
