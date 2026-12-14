/**
 * Copyright (c) 2026 Luozy
 * SPDX-License-Identifier: MIT
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { NotifyConfig } from './types.js'

/**
 * Profile entry id this plugin's config lives under — the entry id declared in
 * cordis.patch.yml (`- id: notify-on-complete`). Under the 0.1.7 SettingsForms
 * API a plugin's settings are addressed by its profile entry id, not by a
 * separately registered namespace.
 */
export const NOTIFY_SETTINGS_NAMESPACE = 'notify-on-complete'

/**
 * Mark a schema node as editable in place.
 *
 * The Loader's volatile contract is read structurally off `schema.meta.volatile`
 * (see `volatileForm` / `isVolatilePath` in `@deepseek-ai/dsh-settings`), so the
 * flag is set directly instead of through the `.volatile()` builder method —
 * that keeps the schema valid regardless of which schemastery build resolves.
 *
 * Mark EXACTLY ONE level. `resolveConfig` rejects a volatile field nested inside
 * another volatile field ("volatile fields require a fixed object path without
 * an enclosing volatile field"), so a volatile object must NOT also mark its
 * children — `isVolatilePath` already covers the whole subtree.
 * @param schema - the schema node to mark.
 * @returns the same node, for inline use.
 */
function volatile<T extends object>(schema: T): T {
  ;(schema as { meta: Record<string, unknown> }).meta = {
    ...((schema as { meta?: Record<string, unknown> }).meta ?? {}),
    volatile: true,
  }
  return schema
}

/**
 * Declarative config schema. The Loader reads this export to derive the entry's
 * config schema, and every editable field is volatile so panel edits apply live.
 */
export const Config = Schema.object({
  enabled: volatile(Schema.boolean().default(true)),
  title: volatile(Schema.string().default('DeepSeek Harness')),
  sound: volatile(Schema.boolean().default(true)),
  sounds: volatile(Schema.object({
    completed: Schema.string().default('Glass'),
    error: Schema.string().default('Sosumi'),
    approval: Schema.string().default('Ping'),
  })),
  quietHours: volatile(Schema.array(Schema.string()).default([])),
  onBlocked: volatile(Schema.boolean().default(true)),
  onQuestion: volatile(Schema.boolean().default(true)),
  onApproval: volatile(Schema.boolean().default(true)),
})

/** Back-compat alias for the schema (the client card and tests use this name). */
export const NotifySettingsSchema = Config

/**
 * Wire this plugin's settings into the harness. The composition entry config
 * stays the base layer, the settings document's user section overrides it, and
 * every committed change applies live without a restart.
 * @param ctx - the plugin context.
 * @param config - the composition entry config (cordis.patch.yml layer).
 * @param setCurrent - sink for the authoritative value; called on attach and on
 * every committed change.
 */
export function installNotifySettings(ctx: Context, config: NotifyConfig, setCurrent: (value: NotifyConfig) => void): void {
  ctx.inject(['settings'], (sctx) => {
    // The 0.1.7 settings service is `SettingsForms`; the pre-0.1.7
    // `settingsScope` service and its `installSettingsSection` helper are gone.
    const settings = (sctx as unknown as {
      settings: {
        configure(presentation: { auto?: boolean }, owner?: unknown): () => void
        describe(options?: { redactSecrets?: boolean }): Array<{ ns: string; value: unknown }>
      }
    }).settings
    // auto: false — this plugin ships its own settings card, so the host must
    // not also auto-generate a schema form for the same entry.
    ;(sctx as unknown as { effect(callback: () => unknown): () => void })
      .effect(() => settings.configure({ auto: false }, ctx.fiber))
    const sync = (): void => {
      try {
        const descriptor = settings.describe({ redactSecrets: true })
          .find((entry) => String(entry.ns) === NOTIFY_SETTINGS_NAMESPACE)
        setCurrent((descriptor === undefined ? config : descriptor.value) as NotifyConfig)
      } catch {
        // The Loader may not have settled this entry yet; the entry config stands.
        setCurrent(config)
      }
    }
    ;(sctx as unknown as { on(name: string, listener: (ns: unknown) => void): () => void })
      .on('settings/document-updated', (ns) => {
        if (String(ns) === NOTIFY_SETTINGS_NAMESPACE) sync()
      })
    sync()
  })
}
