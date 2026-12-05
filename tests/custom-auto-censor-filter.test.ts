// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import type { Scene, ScenePreset } from '../src/shared/types'
import { useLanguageStore } from '../src/renderer/src/lib/i18n'
import { useScenesStore } from '../src/renderer/src/stores/scenes-store'

// [custom] 확인 전 자동칠(딸깍) 씬만 보기 — 보는 동안 확인한 씬은 남고, 새로 칠한 씬은 들어온다
const presets = [
  { id: 1, name: 'A' },
  { id: 2, name: 'B' },
  { id: 3, name: 'C' }
] as ScenePreset[]
const scene = (id: number, presetId: number, extra: Partial<Scene> = {}): Scene =>
  ({ id, presetId, name: String(id), thumbnailPath: `${id}.webp`, ...extra }) as Scene
let scenesOf: Record<number, Scene[]> = {}

beforeEach(() => {
  scenesOf = {
    1: [scene(10, 1, { autoCensor: true }), scene(11, 1), scene(12, 1, { autoCensor: true })],
    2: [scene(20, 2, { autoCensor: true }), scene(21, 2)],
    3: [scene(30, 3)]
  }
  window.nais = {
    invoke: vi.fn(async (channel: string, payload: { presetId?: number }) => {
      if (channel === 'scenes:list') return { items: scenesOf[payload.presetId ?? 0] ?? [] }
      if (channel === 'scenes:reservedTotal') return { total: 0 }
      return undefined
    }),
    on: () => () => {}
  } as unknown as NaisApi
  useLanguageStore.setState({ lang: 'ko' })
  useScenesStore.setState({
    presets,
    activePresetId: 1,
    scenes: scenesOf[1],
    reviewSceneId: null,
    pendingOnly: false,
    autoOnly: false,
    autoSeen: new Set()
  })
})

const seen = (): number[] => [...useScenesStore.getState().autoSeen].sort()

describe('custom: show only unchecked auto paint', () => {
  it('keeps a scene after it is checked and adds scenes painted later', async () => {
    useScenesStore.getState().setAutoOnly(true)
    expect(seen()).toEqual([10, 12])
    // 10을 확인했고, 11이 새로 칠해졌다
    scenesOf[1] = [
      scene(10, 1),
      scene(11, 1, { autoCensor: true }),
      scene(12, 1, { autoCensor: true })
    ]
    await useScenesStore.getState().load()
    expect(seen()).toEqual([10, 11, 12])
    useScenesStore.getState().setAutoOnly(false)
    expect(seen()).toEqual([])
  })

  it('follows the new preset, and turns off where nothing is auto-painted', async () => {
    useScenesStore.getState().setAutoOnly(true)
    await useScenesStore.getState().setActivePreset(2)
    expect(useScenesStore.getState().autoOnly).toBe(true)
    expect(seen()).toEqual([20])
    await useScenesStore.getState().setActivePreset(3)
    expect(useScenesStore.getState().autoOnly).toBe(false)
    expect(seen()).toEqual([])
  })
})
