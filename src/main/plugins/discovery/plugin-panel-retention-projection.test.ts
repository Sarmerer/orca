import { expect, it } from 'vitest'
import { projectPluginPanelRetention } from './plugin-list-projection'

it('sends retainWhenHidden only for an html panel that asked for it', () => {
  expect(projectPluginPanelRetention({})).toEqual({})
  expect(projectPluginPanelRetention({ retainWhenHidden: false })).toEqual({})
  expect(projectPluginPanelRetention({ retainWhenHidden: true })).toEqual({
    retainWhenHidden: true
  })
  expect(projectPluginPanelRetention({ retainWhenHidden: true, ui: 'html' })).toEqual({
    retainWhenHidden: true
  })
  // The schema refuses this; the projection does not rely on that.
  expect(projectPluginPanelRetention({ retainWhenHidden: true, ui: 'components' })).toEqual({})
})
