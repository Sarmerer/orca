import { describe, expect, it } from 'vitest'
import { pluginPanelContributionSchema } from './plugin-panel-contribution'
import { PLUGIN_PANEL_RETAIN_WHEN_HIDDEN_SINCE } from '../manifest/plugin-schema-field-docs'
import { PLUGIN_SCHEMA_NEWEST_SINCE } from '../installation/plugin-host-version'
import { satisfiesOrcaEngineRange } from '../manifest/plugin-manifest-engine-range'
import { pluginEngineFloor } from '../manifest/plugin-engine-floor'

const panel = { id: 'player', title: 'Player', entry: 'dist/panel.html' }

describe('panel retainWhenHidden', () => {
  it('is optional and accepted on html panels', () => {
    expect(pluginPanelContributionSchema.safeParse(panel).success).toBe(true)
    expect(pluginPanelContributionSchema.parse({ ...panel, retainWhenHidden: true })).toEqual({
      ...panel,
      retainWhenHidden: true
    })
    expect(
      pluginPanelContributionSchema.safeParse({ ...panel, ui: 'html', retainWhenHidden: false })
        .success
    ).toBe(true)
  })

  it('is refused on components panels, whatever its value', () => {
    for (const retainWhenHidden of [true, false]) {
      const result = pluginPanelContributionSchema.safeParse({
        ...panel,
        entry: 'dist/panel.js',
        ui: 'components',
        retainWhenHidden
      })
      expect(result.success).toBe(false)
      expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual([
        'retainWhenHidden'
      ])
    }
  })

  it('must be a boolean', () => {
    expect(
      pluginPanelContributionSchema.safeParse({ ...panel, retainWhenHidden: 'yes' }).success
    ).toBe(false)
  })

  it('is read by this build', () => {
    expect(
      satisfiesOrcaEngineRange(
        PLUGIN_SCHEMA_NEWEST_SINCE,
        `>=${PLUGIN_PANEL_RETAIN_WHEN_HIDDEN_SINCE}`
      )
    ).toBe(true)
  })

  it('needs the release after the published v1.4.290, which refuses the unknown key', () => {
    expect(PLUGIN_PANEL_RETAIN_WHEN_HIDDEN_SINCE).toBe('1.4.291')
    expect(
      pluginEngineFloor(pluginPanelContributionSchema, { ...panel, retainWhenHidden: true })
    ).toEqual({ version: PLUGIN_PANEL_RETAIN_WHEN_HIDDEN_SINCE, field: 'retainWhenHidden' })
  })
})
