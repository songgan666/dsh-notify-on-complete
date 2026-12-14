/**
 * Copyright (c) 2026 Luozy
 * SPDX-License-Identifier: MIT
 */
import type { Context } from '@deepseek-ai/cordis'
import { createNotifyApiHandler } from './api.js'
import { blockedBody, buildBody, buildCommands, buildSoundCommands, isSupportedPlatform, resolveSoundName, resultText, soundKeyFor, spawnNotify } from './notify.js'
import { isInQuietHours } from './quiet-hours.js'
import { BlockedNotifier, RunEndNotifier } from './notifier.js'
import { Config, installNotifySettings } from './settings.js'
import type { AgentStatusPayload, NotifyConfig, Session, SessionEvent } from './types.js'

/** The Loader reads this export to derive the entry's editable config schema. */
export { Config }

export const name = 'dsh-notify-on-complete'

/** A live cosmokit volatile reference, as handed over for a `.volatile()` field. */
interface VolatileRef<T> {
  get(): T
}

/**
 * Unwrap one resolved config value. A `.volatile()` field is handed over as a
 * live cosmokit `Volatile` reference (`{ get() }`) rather than a raw value, so
 * reading it directly yields an object — every consumer below needs the plain
 * value instead. Non-volatile values pass through untouched.
 * @param value - the raw config value.
 * @returns the plain value.
 */
function unwrap(value: unknown): unknown {
  return value !== null && typeof value === 'object' && typeof (value as VolatileRef<unknown>).get === 'function'
    ? (value as VolatileRef<unknown>).get()
    : value
}

/**
 * Plain snapshot of the resolved config with every volatile reference
 * unwrapped. Used for validation and as the initial authoritative value;
 * {@link installNotifySettings} replaces it with the settings document's value.
 * @param config - the resolved entry config.
 * @returns the plain config.
 */
function snapshot(config: Record<string, unknown>): NotifyConfig {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config ?? {})) out[key] = unwrap(value)
  return out as NotifyConfig
}

/**
 * Notify the OS when a root-session run ends. Watches `agent/status` for the
 * root agent returning to `'idle'` (the harness's run-ended signal) and
 * reports the latest `turn/end` reason recorded on `session/event`, so a run
 * spanning many turns (goal rounds, follow-ups) produces exactly one
 * notification with its true final result. Subagent sessions are excluded via
 * `header.origin === 'subagent'`.
 *
 * Config validation fails loud at load time; `enabled: false` registers
 * nothing; unsupported platforms are skipped with a warning instead of
 * throwing inside event listeners. Blocking interactions (questions and
 * approvals) during a session also fire an immediate notification.
 * @param ctx - the plugin context.
 * @param config - the resolved entry config, still holding volatile references.
 */
export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  // Volatile fields arrive as live references, so validate and read the
  // unwrapped snapshot — a `Volatile` object is not a boolean.
  let current: NotifyConfig = snapshot(config)
  if (current.enabled !== undefined && typeof current.enabled !== 'boolean') {
    throw new Error(`dsh-notify-on-complete: config.enabled must be a boolean, got ${typeof current.enabled}`)
  }
  if (current.title !== undefined && typeof current.title !== 'string') {
    throw new Error(`dsh-notify-on-complete: config.title must be a string, got ${typeof current.title}`)
  }
  if (current.sound !== undefined && typeof current.sound !== 'boolean') {
    throw new Error(`dsh-notify-on-complete: config.sound must be a boolean, got ${typeof current.sound}`)
  }
  for (const key of ['onBlocked', 'onQuestion', 'onApproval'] as const) {
    if (current[key] !== undefined && typeof current[key] !== 'boolean') {
      throw new Error(`dsh-notify-on-complete: config.${key} must be a boolean, got ${typeof current[key]}`)
    }
  }
  if (current.quietHours !== undefined && (!Array.isArray(current.quietHours) || !current.quietHours.every((range) => typeof range === 'string'))) {
    throw new Error(`dsh-notify-on-complete: config.quietHours must be an array of strings, got ${typeof current.quietHours}`)
  }

  // Settings wiring is best-effort: a settings-service problem must never stop
  // the notifications themselves, so it is isolated here rather than left to
  // abort the whole apply.
  try {
    installNotifySettings(ctx, current, (value) => { current = value })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-notify-on-complete: settings wiring failed — ${(error as Error)?.message ?? String(error)}`)
  }

  // The browser settings card reads and writes through this route: the
  // harness's settings API serves only an explicit allowlist to the web
  // client, so the plugin exposes its own config JSON route instead. The
  // webServer service mounts after this bundle in web profiles, so wait on
  // the service rather than reading it at apply time; CLI one-shot runs never
  // satisfy the injection and the route simply never registers.
  ctx.inject(['webServer'], (sctx) => {
    const webServer = sctx.get('webServer') as {
      register(route: {
        kind: 'prefix'
        path: string
        handler: (req: unknown, res: unknown) => Promise<void>
      }): () => void
    }
    sctx.effect(
      () => webServer.register({
        kind: 'prefix',
        path: '/notify-on-complete/api',
        handler: createNotifyApiHandler(ctx) as unknown as (req: unknown, res: unknown) => Promise<void>,
      }),
      'dsh-notify-on-complete: settings api route',
    )
  })

  if (!(current.enabled ?? true)) return

  if (!isSupportedPlatform(process.platform)) {
    ctx.logger?.warn?.(`dsh-notify-on-complete: unsupported platform "${process.platform}" — notifications disabled`)
    return
  }

  /** Suppressed during quiet hours and when disabled. */
  const active = (): boolean => (current.enabled ?? true) && !isInQuietHours(new Date(), current.quietHours ?? [])

  const notifier = new RunEndNotifier({
    notify: (kind: string, sessionId: string, sessionTitle: string): void => {
      if (!active()) return
      const soundName = resolveSoundName(current.sounds, soundKeyFor(kind))
      spawnNotify(buildCommands(process.platform, current.title ?? 'DeepSeek Harness', buildBody(resultText(kind), sessionId, sessionTitle), soundName, current.sound ?? true))
      if (current.sound ?? true) spawnNotify(buildSoundCommands(process.platform, soundName))
    },
  })

  const blockedNotifier = new BlockedNotifier({
    notify: (kind: string, detail: string, sessionId: string, sessionTitle: string): void => {
      if (!(current.onBlocked ?? true)) return
      if (kind === 'question' && !(current.onQuestion ?? true)) return
      if (kind === 'approval' && !(current.onApproval ?? true)) return
      if (!active()) return
      const soundName = resolveSoundName(current.sounds, soundKeyFor(kind))
      spawnNotify(buildCommands(process.platform, current.title ?? 'DeepSeek Harness', blockedBody(kind, detail, sessionId, sessionTitle), soundName, current.sound ?? true))
      if (current.sound ?? true) spawnNotify(buildSoundCommands(process.platform, soundName))
    },
    onQuestion: true,
    onApproval: true,
  })
  // The actual switches are judged dynamically inside the callback from
  // `current`, so the constructor flags stay all-on.

  // The harness's typed `session/event` and `agent/status` declarations live in
  // the unpublished @deepseek-ai/dsh-session / @deepseek-ai/dsh-agent packages,
  // so register with a narrowed cast; the payload shapes are pinned
  // structurally in types.ts.
  const register = ctx.on as unknown as (
    name: string,
    listener: (...args: unknown[]) => void,
  ) => () => void
  register('session/event', (...args: unknown[]): void => {
    const session = args[0] as Session
    const event = args[1] as SessionEvent
    notifier.onSessionEvent(session, event)
    blockedNotifier?.onSessionEvent(session, event)
  })
  register('agent/status', (...args: unknown[]): void => {
    notifier.onAgentStatus(args[0] as AgentStatusPayload)
  })
}
