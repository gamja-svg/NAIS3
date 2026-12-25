import { runWatchGeneration } from '../lib/custom-watch-generation'
import { create } from 'zustand'
import { applySceneRequest } from '@shared/scene-request'
import { WATCH_AUTOGEN_KEY, WATCH_AUTOGEN_LIMIT, canAutoGenerate } from '@shared/custom-watch'
import { toast } from './toast-store'
import { useAutoGenStore } from './custom-autogen-store'
import { t } from '../lib/i18n'
import { topSetSummary } from '../lib/custom-top-set'
import { recordNav } from '../lib/nav-history'
import type { MessageId } from '@shared/i18n'
import type {
  GenerationRequest,
  Scene,
  SceneCharacter,
  SceneCast,
  SceneImage,
  ScenePreset,
  WatchFolderFailure,
  WatchGenerationReport
} from '@shared/types'
import { enabledCharacters, useCharactersStore } from './characters-store'
import { useFragmentNegativeStore } from './custom-fragment-negative-store'
import { useFragmentsStore } from './fragments-store'
import { randomSeed, useGenerationStore } from './generation-store'
import { useLayoutStore } from './layout-store'

export { appendPrompt } from '@shared/scene-request'

// [custom] 감시 폴더 실패 사유 문구
const WATCH_FAILURE_TEXT: Record<WatchFolderFailure, MessageId> = {
  unrecognized: 'ui.unrecognizedSceneJson',
  empty: 'ui.noScenesToImport',
  noPreset: 'ui.customWatchNoPreset',
  ambiguousPreset: 'ui.customWatchAmbiguousPreset',
  tooLarge: 'ui.customWatchTooLarge',
  readError: 'ui.customWatchReadError'
}

const PAGE = 80 // 씬 상세 이미지 페이지 크기 (수만 장 대비: 한 번에 전부 로드 금지)
let reserving = false
let loadSeq = 0 // load() 비동기 응답 순서 보장용
let imagesSeq = 0 // loadImages() 비동기 응답 순서 보장용
let selectionAnchor: number | null = null // 쉬프트 범위 선택 기준점 (마지막 일반 클릭 씬)

interface ScenesState {
  presets: ScenePreset[]
  activePresetId: number
  scenes: Scene[]
  selectedId: number | null // 상세로 연 씬
  editMode: boolean
  selection: Set<number> // 편집 모드 체크된 씬들
  columns: number // 2~5
  cardOrientation: 'portrait' | 'landscape' | 'square' // 카드 비율 고정 (해상도 무관)

  // 상세 이미지 (페이지네이션)
  images: SceneImage[]
  imagesTotal: number
  imagesLoading: boolean
  /** 씬 상세 "즐겨찾기만 보기" 필터 (N4) */
  favoritesOnly: boolean

  loadPresets: () => Promise<void>
  setActivePreset: (id: number) => Promise<void>
  /** [custom] 씬 목록에서 찾아가 강조할 씬 (히스토리 '씬 위치로 이동') — 목록이 스크롤한 뒤 비운다 */
  focusSceneId: number | null
  goToScene: (presetId: number, sceneId: number) => Promise<void>
  clearFocusScene: () => void
  /** [custom] 변경 후 미생성 씬만 보기 (씬 위치로 이동이 가려진 씬을 보여 주려고 끌 수 있게 스토어에 둔다) */
  pendingOnly: boolean
  setPendingOnly: (on: boolean) => void
  /** [custom] 확인 전 자동칠(딸깍) 씬만 보기 */
  autoOnly: boolean
  /** [custom] 자동칠만 보는 동안 한 번이라도 자동칠이었던 씬 — 확인해도 목록에서 바로 사라지지 않게 */
  autoSeen: ReadonlySet<number>
  setAutoOnly: (on: boolean) => void
  /** [custom] 검수 모드에서 보고 있는 씬 (null = 꺼짐) — 대표 이미지를 한 장씩 넘겨 본다 */
  reviewSceneId: number | null
  setReviewScene: (id: number | null) => void
  createPreset: (name: string) => Promise<void>
  renamePreset: (id: number, name: string) => Promise<void>
  deletePreset: (id: number) => Promise<void>
  /** 프리셋 순서 이동 (dir: -1 위 / +1 아래) */
  /** 프리셋 드래그 정렬 — 새 id 순서 반영 */
  reorderPresets: (ids: number[]) => Promise<void>
  /** [custom] 프리셋을 목록에서 한 칸 위(-1)·아래(+1)로 옮긴다 */
  movePreset: (id: number, dir: -1 | 1) => Promise<void>
  /**
   * [custom] 이전(-1)·다음(+1) 프리셋으로 넘어간다 (끝에서는 그대로).
   * 검수 모드에서 넘기면 넘어간 프리셋의 첫 그림으로 검수를 이어 간다.
   */
  stepPreset: (dir: -1 | 1) => Promise<void>

  load: () => Promise<void>
  select: (id: number | null) => void
  setEditMode: (v: boolean) => void
  setColumns: (n: number) => void
  setCardOrientation: (o: 'portrait' | 'landscape' | 'square') => void
  toggleSelected: (id: number) => void
  /** 쉬프트 클릭 — 마지막 클릭 씬과 이 씬 사이(양끝 포함)를 모두 선택 */
  rangeSelect: (id: number) => void
  selectAll: () => void
  clearSelection: () => void

  create: (name: string) => Promise<void>
  update: (id: number, patch: Partial<Scene>) => Promise<void>
  duplicate: (id: number) => Promise<void>
  remove: (id: number) => Promise<void>
  reorder: (ids: number[]) => Promise<void>
  /** 프리셋의 새 씬 기본 해상도 설정 (N3) */
  setPresetDefaultResolution: (id: number, width: number, height: number) => Promise<void>

  // 출연(Cast) — 예약에 붙는 캐릭터/레퍼런스 구성 ('' = 사이드바 설정)
  casts: SceneCast[]
  activeCastId: string
  setActiveCast: (id: string) => void
  addCast: (data: Pick<SceneCast, 'name' | 'characterIds' | 'charRefIds' | 'vibeIds'>) => void
  updateCast: (id: string, patch: Partial<SceneCast>) => void
  removeCast: (id: string) => void
  reorderCasts: (ids: string[]) => void

  // 예약
  /** 모든 프리셋의 예약 총합 — 좌측 "씬 생성 n장" 표시 (예약 수 = 생성 수) */
  reservedTotal: number
  refreshReservedTotal: () => Promise<void>
  adjustReserve: (id: number, delta: number) => Promise<void>
  /** 예약 수 직접 지정 — 배지 숫자를 클릭해 입력 (배치 단위 증감과 달리 입력값 그대로) */
  setReserve: (id: number, count: number) => Promise<void>
  adjustReserveAll: (delta: number) => Promise<void>
  /** [custom] 고른 씬들만 예약 증감 (미생성만 보기에서 '전체 1장 예약'이 쓰는 경로) */
  adjustReserveScenes: (ids: number[], delta: number) => Promise<void>
  clearReserveAll: () => Promise<void>

  // 편집 모드 일괄
  bulkMove: (presetId: number) => Promise<void>
  bulkDelete: () => Promise<void>
  bulkSetResolution: (width: number, height: number) => Promise<void>
  bulkAdjustReserve: (delta: number) => Promise<void>
  bulkClearFavorites: () => Promise<void>
  bulkClearImages: () => Promise<void>
  bulkExportZip: () => Promise<void>

  /** 완료 즉시 카드 썸네일을 새 원본으로 낙관적 갱신 (튐 방지) */
  setSceneThumb: (sceneId: number, filePath: string) => void
  loadImages: (sceneId: number, reset: boolean) => Promise<void>
  toggleFavorite: (imageId: number) => Promise<void>
  deleteImage: (imageId: number) => Promise<void>
  /** 즐겨찾기만 보기 토글 (N4) */
  setFavoritesOnly: (v: boolean) => void
  /** 즐겨찾기 제외 전체 삭제 (N5) */
  deleteNonFavorites: (sceneId: number) => Promise<number>

  /** 모든 프리셋의 예약을 프리셋 순서대로 전부 큐에 넣는다 (프리셋별 캐릭터 바인드 적용) */
  generateReserved: () => Promise<void>
  /** 프리셋 캐릭터 바인드 (null = 해제) */
  /** 이 씬 1장 바로 생성 (예약 없이 — NAIS2식 즉석 생성) */
  generateOne: (sceneId: number) => Promise<void>
  /** [custom] 검수 모드의 바로 다시 뽑기 — 이 씬 1장, 시드 고정이어도 새 시드 */
  regenerateScene: (sceneId: number) => Promise<void>
  /** [custom] 일괄 확인 — 이 씬들의 미생성 표시를 한 번에 끈다 (남은 게 없으면 미생성만 보기도 끈다) */
  ackPendingScenes: (ids: number[]) => Promise<void>
  /** [custom] 씬 메모(별명) — 화면은 바로 바꾸고 저장은 뒤따른다. 빈 글자면 지운다 */
  setMemo: (id: number, memo: string) => Promise<void>
  /** [custom] 씬별 투명 배경 켜기·끄기 */
  setTransparent: (id: number, on: boolean) => Promise<void>
  /** [custom] 씬별 인물 ([]면 끄기) */
  setCharacters: (id: number, characters: SceneCharacter[]) => Promise<void>
  /** [custom] 씬별 레퍼런스 끄기·켜기 */
  setReferencesOff: (id: number, off: boolean) => Promise<void>
}

/**
 * 출연의 캐릭터 카드 해석 — 출연이 있으면 그 카드들(enabled 무시),
 * 사이드바 출연(null)이면 켜둔 캐릭터. 삭제된 카드 id는 건너뛴다.
 */
function resolveCharacters(cast: SceneCast | null): ReturnType<typeof enabledCharacters> {
  if (!cast) return enabledCharacters()
  const byId = new Map(useCharactersStore.getState().items.map((c) => [c.id, c]))
  return cast.characterIds.map((id) => byId.get(id)).filter((c) => c != null)
}

/** Capture the renderer-owned parameters for one cast; scene fields are applied separately.
 * Reference data and wildcard expansion keep their existing generation-time behavior.
 */
function buildCastRequest(cast: SceneCast | null): GenerationRequest {
  const base = useGenerationStore.getState().request
  const src = useGenerationStore.getState().source
  // 3분할 꺼진 상태면 promptParts를 요청/메타데이터에 싣지 않는다
  const splitEnabled = useGenerationStore.getState().promptSplitEnabled
  const characterPrompts = resolveCharacters(cast).map((c) => ({
    prompt: c.prompt,
    negativePrompt: c.negativePrompt,
    center: c.center,
    enabled: true as const
  }))
  return {
    ...base,
    promptParts: splitEnabled ? base.promptParts : undefined,
    width: src ? src.width : base.width,
    height: src ? src.height : base.height,
    characterPrompts,
    // 출연 예약이면 바이브/캐릭레퍼도 출연 것으로 (빈 배열 = 없이 생성)
    ...(cast ? { vibeIds: cast.vibeIds, charRefIds: cast.charRefIds } : {}),
    source: src
      ? {
          imageBase64: src.imageBase64,
          maskBase64: src.maskBase64,
          strength: base.i2iStrength ?? 0.7,
          noise: base.i2iNoise ?? 0
        }
      : undefined
  }
}

export const useScenesStore = create<ScenesState>((set, get) => ({
  presets: [],
  activePresetId: 1,
  scenes: [],
  selectedId: null,
  editMode: false,
  selection: new Set(),
  columns: Number(localStorage.getItem('scene_columns')) || 3,
  cardOrientation:
    (localStorage.getItem('scene_orientation') as 'portrait' | 'landscape' | 'square') ||
    'portrait',
  images: [],
  imagesTotal: 0,
  imagesLoading: false,
  favoritesOnly: false,

  loadPresets: async () => {
    const { items } = await window.nais.invoke('scenePresets:list', undefined)
    set({ presets: items })
    if (!items.some((p) => p.id === get().activePresetId) && items[0]) {
      set({ activePresetId: items[0].id })
    }
    await get().load()
  },
  focusSceneId: null,
  goToScene: async (presetId, sceneId) => {
    // [custom] 검수 중에 히스토리에서 고르면 검수 화면이 그 씬으로 간다
    const reviewing = get().reviewSceneId != null
    useLayoutStore.getState().setCenterMode('scene')
    if (get().activePresetId !== presetId) await get().setActivePreset(presetId)
    else if (get().selectedId != null) get().select(null) // 씬 상세를 닫고 목록으로
    // 히스토리를 연 뒤에 씬이 지워졌을 수 있다
    const target = get().scenes.find((s) => s.id === sceneId)
    if (!target) {
      toast(t('ui.customSceneNotFound'), 'error')
      return
    }
    // 미생성만 보는 중이라 안 보이는 씬이면 필터를 끈다
    if (get().pendingOnly && !target.pending) set({ pendingOnly: false })
    if (get().autoOnly && !target.autoCensor && !get().autoSeen.has(sceneId))
      set({ autoOnly: false, autoSeen: new Set() })
    set({ focusSceneId: sceneId })
    if (reviewing && target.thumbnailPath) set({ reviewSceneId: sceneId })
  },
  pendingOnly: false,
  setPendingOnly: (on) => set({ pendingOnly: on }),
  autoOnly: false,
  autoSeen: new Set(),
  setAutoOnly: (on) =>
    set({
      autoOnly: on,
      autoSeen: on
        ? new Set(
            get()
              .scenes.filter((s) => s.autoCensor)
              .map((s) => s.id)
          )
        : new Set()
    }),
  clearFocusScene: () => set({ focusSceneId: null }),
  reviewSceneId: null,
  setReviewScene: (id) => set({ reviewSceneId: id }),
  setActivePreset: async (id) => {
    selectionAnchor = null
    set({
      activePresetId: id,
      selectedId: null,
      selection: new Set(),
      reviewSceneId: null,
      autoSeen: new Set()
    })
    await get().load()
    // [custom] 자동칠만 보는 중이면 새 프리셋의 자동칠로 다시 잡는다 (없으면 끈다)
    if (get().autoOnly) {
      const ids = get()
        .scenes.filter((s) => s.autoCensor)
        .map((s) => s.id)
      set(ids.length > 0 ? { autoSeen: new Set(ids) } : { autoOnly: false })
    }
  },
  createPreset: async (name) => {
    const { id } = await window.nais.invoke('scenePresets:create', { name })
    await get().loadPresets()
    await get().setActivePreset(id)
  },
  renamePreset: async (id, name) => {
    set({ presets: get().presets.map((p) => (p.id === id ? { ...p, name } : p)) })
    await window.nais.invoke('scenePresets:rename', { id, name })
  },
  deletePreset: async (id) => {
    await window.nais.invoke('scenePresets:delete', { id })
    await get().loadPresets()
  },
  reorderPresets: async (ids) => {
    const byId = new Map(get().presets.map((p) => [p.id, p]))
    set({ presets: ids.map((pid) => byId.get(pid)!).filter(Boolean) })
    await window.nais.invoke('scenePresets:reorder', { ids })
  },
  movePreset: async (id, dir) => {
    const ids = get().presets.map((p) => p.id)
    const from = ids.indexOf(id)
    const to = from + dir
    if (from < 0 || to < 0 || to >= ids.length) return
    ids.splice(to, 0, ...ids.splice(from, 1))
    await get().reorderPresets(ids)
  },
  stepPreset: async (dir) => {
    const { presets, activePresetId, reviewSceneId } = get()
    const next = presets[presets.findIndex((p) => p.id === activePresetId) + dir]
    if (!next || next.id === activePresetId) return
    const reviewing = reviewSceneId != null
    // 보던 씬의 자리 — 넘어간 프리셋에서도 같은 씬(같은 이름, 없으면 같은 순서)을 이어서 본다
    const before = get().scenes
    const at = Math.max(
      0,
      before.findIndex((s) => s.id === reviewSceneId)
    )
    const name = before[at]?.name
    await get().setActivePreset(next.id) // 검수는 여기서 닫힌다 (씬 목록이 바뀐다)
    if (!reviewing || get().activePresetId !== next.id) return
    const { scenes, pendingOnly, autoOnly } = get()
    const ok = (s: Scene | undefined): s is Scene =>
      !!s &&
      !!s.thumbnailPath &&
      (!pendingOnly || s.pending === true) &&
      (!autoOnly || s.autoCensor === true)
    let first = scenes.find((s) => s.name === name && ok(s))
    // 그 자리에 그림이 없으면 가장 가까운 그림 있는 씬 (뒤쪽 먼저)
    for (let d = 0; !first && d < scenes.length; d++) {
      const after = scenes[at + d]
      const earlier = scenes[at - d]
      first = ok(after) ? after : ok(earlier) ? earlier : undefined
    }
    if (first) set({ reviewSceneId: first.id })
    else toast(t('ui.customPresetNoPicturesValue', next.name), 'info')
  },
  setPresetDefaultResolution: async (id, width, height) => {
    set({
      presets: get().presets.map((p) =>
        p.id === id ? { ...p, defaultWidth: width, defaultHeight: height } : p
      )
    })
    await window.nais.invoke('scenePresets:setDefaultResolution', { id, width, height })
  },

  load: async () => {
    // 시퀀스 가드: 생성 중 scenes:changed가 연달아 오면 응답이 뒤섞여 옛 썸네일이 남을 수 있음
    const seq = ++loadSeq
    const presetId = get().activePresetId
    const { items } = await window.nais.invoke('scenes:list', { presetId })
    void get().refreshReservedTotal() // 예약 총합(전 프리셋)도 함께 갱신
    if (seq !== loadSeq || get().activePresetId !== presetId) return // 더 최신 로드가 있으면 폐기
    // [custom] 자동칠만 보는 중에 새로 칠한 씬도 목록에 넣는다 (확인한 씬은 그대로 남긴다)
    const fresh = get().autoOnly
      ? items.filter((s) => s.autoCensor && !get().autoSeen.has(s.id))
      : []
    if (fresh.length > 0)
      set({ scenes: items, autoSeen: new Set([...get().autoSeen, ...fresh.map((s) => s.id)]) })
    else set({ scenes: items })
  },
  select: (selectedId) => {
    if (selectedId !== get().selectedId) recordNav() // 마우스 뒤로/앞으로용 히스토리
    set({ selectedId, images: [], imagesTotal: 0, favoritesOnly: false })
    if (selectedId != null) void get().loadImages(selectedId, true)
  },
  setEditMode: (editMode) => {
    selectionAnchor = null
    set({ editMode, selection: new Set() })
  },
  setColumns: (columns) => {
    set({ columns })
    localStorage.setItem('scene_columns', String(columns))
  },
  setCardOrientation: (cardOrientation) => {
    set({ cardOrientation })
    localStorage.setItem('scene_orientation', cardOrientation)
  },
  toggleSelected: (id) => {
    const next = new Set(get().selection)
    next.has(id) ? next.delete(id) : next.add(id)
    selectionAnchor = id
    set({ selection: next })
  },
  rangeSelect: (id) => {
    const { scenes } = get()
    const from = scenes.findIndex((s) => s.id === selectionAnchor)
    const to = scenes.findIndex((s) => s.id === id)
    if (from === -1 || to === -1) {
      get().toggleSelected(id)
      return
    }
    const next = new Set(get().selection)
    for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(scenes[i].id)
    // 앵커는 유지 — 파일탐색기처럼 연속 쉬프트 클릭이 같은 기준점에서 범위를 다시 잡는다
    set({ selection: next })
  },
  selectAll: () => set({ selection: new Set(get().scenes.map((s) => s.id)) }),
  clearSelection: () => set({ selection: new Set() }),

  create: async (name) => {
    await window.nais.invoke('scenes:create', { presetId: get().activePresetId, name })
    await get().load()
  },
  update: async (id, patch) => {
    // [custom] 내용이 실제로 달라지면 카드의 '미생성' 표시도 바로 켠다 (서버 판정과 같은 기준)
    const changesContent = (s: Scene): boolean =>
      (patch.prompt !== undefined && patch.prompt !== s.prompt) ||
      (patch.negativePrompt !== undefined && patch.negativePrompt !== s.negativePrompt) ||
      (patch.width !== undefined && patch.width !== s.width) ||
      (patch.height !== undefined && patch.height !== s.height)
    set({
      scenes: get().scenes.map((s) =>
        s.id === id ? { ...s, ...patch, pending: s.pending || changesContent(s) } : s
      )
    })
    await window.nais.invoke('scenes:update', {
      id,
      patch: {
        name: patch.name,
        prompt: patch.prompt,
        negativePrompt: patch.negativePrompt,
        width: patch.width,
        height: patch.height,
        reserveCount: patch.reserveCount
      }
    })
  },
  duplicate: async (id) => {
    await window.nais.invoke('scenes:duplicate', { id })
    await get().load()
  },
  remove: async (id) => {
    await window.nais.invoke('scenes:delete', { id })
    if (get().selectedId === id) set({ selectedId: null })
    await get().load()
  },
  reorder: async (ids) => {
    set({ scenes: ids.map((id) => get().scenes.find((s) => s.id === id)!).filter(Boolean) })
    await window.nais.invoke('scenes:reorder', { ids })
  },

  reservedTotal: 0,
  refreshReservedTotal: async () => {
    const { total } = await window.nais.invoke('scenes:reservedTotal', undefined)
    set({ reservedTotal: total })
  },
  adjustReserve: async (id, delta) => {
    const scene = get().scenes.find((s) => s.id === id)
    if (!scene) return
    // 예약은 배치 생성 개수 단위로 (배치 3이면 +3/-3 — NAIS2 워크플로).
    // 현재 선택된 출연의 예약을 증감 — 예약이 "누구로 뽑을지"를 기억한다
    const castId = get().activeCastId
    const step = delta * (useGenerationStore.getState().batchCount || 1)
    const reserves = { ...scene.reserves }
    const next = Math.max(0, (reserves[castId] ?? 0) + step)
    if (next > 0) reserves[castId] = next
    else delete reserves[castId]
    const reserveCount = Object.values(reserves).reduce((a, b) => a + b, 0)
    set({
      scenes: get().scenes.map((s) => (s.id === id ? { ...s, reserves, reserveCount } : s))
    })
    await window.nais.invoke('scenes:setReserves', { id, reserves })
    void get().refreshReservedTotal()
  },
  setReserve: async (id, count) => {
    const scene = get().scenes.find((s) => s.id === id)
    if (!scene) return
    // 숫자를 직접 입력한 경우 — 배치 단위 증감이 아니라 입력값 그대로 (0이면 예약 해제)
    const castId = get().activeCastId
    const reserves = { ...scene.reserves }
    const next = Math.max(0, Math.min(9999, Math.floor(count)))
    if (next > 0) reserves[castId] = next
    else delete reserves[castId]
    const reserveCount = Object.values(reserves).reduce((a, b) => a + b, 0)
    set({
      scenes: get().scenes.map((s) => (s.id === id ? { ...s, reserves, reserveCount } : s))
    })
    await window.nais.invoke('scenes:setReserves', { id, reserves })
    void get().refreshReservedTotal()
  },
  adjustReserveScenes: async (ids, delta) => {
    const castId = get().activeCastId
    const step = delta * (useGenerationStore.getState().batchCount || 1)
    const wanted = new Set(ids)
    const changed: { id: number; reserves: Record<string, number> }[] = []
    set({
      scenes: get().scenes.map((s) => {
        if (!wanted.has(s.id)) return s
        const reserves = { ...s.reserves }
        const next = Math.max(0, (reserves[castId] ?? 0) + step)
        if (next > 0) reserves[castId] = next
        else delete reserves[castId]
        changed.push({ id: s.id, reserves })
        return { ...s, reserves, reserveCount: Object.values(reserves).reduce((a, b) => a + b, 0) }
      })
    })
    for (const item of changed) await window.nais.invoke('scenes:setReserves', item)
    void get().refreshReservedTotal()
  },
  adjustReserveAll: async (delta) => {
    const castId = get().activeCastId
    const step = delta * (useGenerationStore.getState().batchCount || 1)
    set({
      scenes: get().scenes.map((s) => {
        const reserves = { ...s.reserves }
        const next = Math.max(0, (reserves[castId] ?? 0) + step)
        if (next > 0) reserves[castId] = next
        else delete reserves[castId]
        return { ...s, reserves, reserveCount: Object.values(reserves).reduce((a, b) => a + b, 0) }
      })
    })
    await window.nais.invoke('scenes:adjustReserveAll', {
      presetId: get().activePresetId,
      castId,
      delta: step
    })
    void get().refreshReservedTotal()
  },
  clearReserveAll: async () => {
    set({ scenes: get().scenes.map((s) => ({ ...s, reserveCount: 0, reserves: {} })) })
    await window.nais.invoke('scenes:setReserveAll', { presetId: get().activePresetId, count: 0 })
    void get().refreshReservedTotal()
  },

  bulkMove: async (presetId) => {
    const ids = [...get().selection]
    await window.nais.invoke('scenes:bulkMove', { ids, presetId })
    set({ selection: new Set() })
    await get().load()
  },
  bulkDelete: async () => {
    const ids = [...get().selection]
    await window.nais.invoke('scenes:bulkDelete', { ids })
    set({ selection: new Set() })
    await get().load()
  },
  bulkSetResolution: async (width, height) => {
    const ids = [...get().selection]
    await window.nais.invoke('scenes:bulkSetResolution', { ids, width, height })
    await get().load()
  },
  bulkAdjustReserve: async (delta) => {
    // 선택한 씬만 증감 — 단위·대상 출연은 카드의 +/-와 동일 (배치 개수 × 현재 출연)
    const ids = get().selection
    if (ids.size === 0) return
    const castId = get().activeCastId
    const step = delta * (useGenerationStore.getState().batchCount || 1)
    set({
      scenes: get().scenes.map((s) => {
        if (!ids.has(s.id)) return s
        const reserves = { ...s.reserves }
        const next = Math.max(0, (reserves[castId] ?? 0) + step)
        if (next > 0) reserves[castId] = next
        else delete reserves[castId]
        return { ...s, reserves, reserveCount: Object.values(reserves).reduce((a, b) => a + b, 0) }
      })
    })
    await window.nais.invoke('scenes:bulkAdjustReserve', { ids: [...ids], castId, delta: step })
    void get().refreshReservedTotal()
  },
  bulkClearFavorites: async () => {
    await window.nais.invoke('scenes:bulkClearFavorites', { ids: [...get().selection] })
  },
  bulkClearImages: async () => {
    await window.nais.invoke('scenes:bulkClearImages', { ids: [...get().selection] })
    set({ selection: new Set() })
    await get().load()
  },
  bulkExportZip: async () => {
    await window.nais.invoke('scenes:bulkExportZip', { ids: [...get().selection] })
  },

  setSceneThumb: (sceneId, filePath) =>
    set({
      // thumbnailUrl 비우고 thumbnailPath로 → 카드가 새 원본을 즉시 표시.
      // 즐겨찾기가 있는 씬은 즐겨찾기가 썸네일 고정이라 교체하지 않는다 (개수만 갱신)
      scenes: get().scenes.map((s) =>
        s.id === sceneId
          ? s.hasFavorite
            ? { ...s, imageCount: s.imageCount + 1, pending: false }
            : {
                ...s,
                thumbnailUrl: '',
                thumbnailPath: filePath,
                imageCount: s.imageCount + 1,
                pending: false
              }
          : s
      )
    }),

  loadImages: async (sceneId, reset) => {
    if (!reset && get().imagesLoading) return // 페이지네이션 중복 방지 (reset은 항상 허용)
    const seq = ++imagesSeq
    set({ imagesLoading: true })
    const offset = reset ? 0 : get().images.length
    const { items, total } = await window.nais.invoke('scenes:images', {
      sceneId,
      // [upstream 1.0.35] 같은 씬을 다시 읽을 땐(생성 완료 등) 이미 펼친 만큼 유지 — 스크롤·크게 보기가 튀지 않게
      limit: reset ? Math.max(PAGE, get().images.length) : PAGE,
      offset,
      favoritesOnly: get().favoritesOnly
    })
    if (seq !== imagesSeq || get().selectedId !== sceneId) return // 더 최신 로드가 있으면 폐기
    set((s) => ({
      images: reset ? items : [...s.images, ...items],
      imagesTotal: total,
      imagesLoading: false
    }))
  },
  toggleFavorite: async (imageId) => {
    const img = get().images.find((i) => i.id === imageId)
    if (!img) return
    const favorite = !img.favorite
    set({ images: get().images.map((i) => (i.id === imageId ? { ...i, favorite } : i)) })
    await window.nais.invoke('images:setFavorite', { id: imageId, favorite })
    // 카드 썸네일이 즐겨찾기 우선이라 목록도 갱신
    await get().load()
  },
  deleteImage: async (imageId) => {
    const target = get().images.find((i) => i.id === imageId)
    set({
      images: get().images.filter((i) => i.id !== imageId),
      imagesTotal: Math.max(0, get().imagesTotal - 1)
    })
    // 메인 프리뷰가 이 파일을 보고 있으면 정리 — 삭제 후 깨진(NULL) 이미지 방지 (B8)
    const gen = useGenerationStore.getState()
    if (target && gen.viewingFilePath === target.filePath) gen.view(null)
    // 씬 상세의 명시적 삭제 — 파일까지 삭제 (히스토리 삭제와 달리)
    await window.nais.invoke('images:delete', { id: imageId, deleteFile: true })
    void gen.refreshHistory()
    // [custom] 지운 그림이 대표 그림이었을 수 있다 — 카드의 그림·장수를 바로 맞춘다 (F5 없이)
    void get().load()
  },
  setFavoritesOnly: (v) => {
    if (v === get().favoritesOnly) return
    set({ favoritesOnly: v, images: [], imagesTotal: 0 })
    const id = get().selectedId
    if (id != null) void get().loadImages(id, true)
  },
  deleteNonFavorites: async (sceneId) => {
    const { deleted } = await window.nais.invoke('scenes:deleteNonFavorites', { sceneId })
    if (deleted > 0) {
      await get().loadImages(sceneId, true)
      void get().load() // 카드 썸네일/카운트 갱신
      void useGenerationStore.getState().refreshHistory()
    }
    return deleted
  },

  generateReserved: async () => {
    if (reserving) return
    reserving = true
    try {
      // Capture all renderer-owned settings before the first asynchronous boundary.
      const casts = [null, ...get().casts].map((cast) => ({
        castId: cast?.id ?? '',
        request: buildCastRequest(cast)
      }))
      // 브라우저 런타임은 이 채널에 결과를 돌려주지 않으므로(undefined) 구조 분해하지 않는다
      const result = (await window.nais.invoke('scenes:enqueueReserved', {
        casts,
        seedLocked: useGenerationStore.getState().seedLocked
      })) as { blocked?: string } | undefined
      // 무료 범위 지킴이가 예약 전에 막음 — 예약은 그대로 남는다
      if (result?.blocked) toast(result.blocked, 'error')
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      try {
        await Promise.all([get().load(), get().refreshReservedTotal()])
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), 'error')
      } finally {
        reserving = false
      }
    }
  },

  generateOne: async (sceneId) => {
    const scene = get().scenes.find((s) => s.id === sceneId)
    if (!scene) return
    // 단건 생성도 현재 선택된 출연으로 (셀렉터가 곧 "지금 누구로 뽑는지")
    const castId = get().activeCastId
    const cast = castId === '' ? null : (get().casts.find((c) => c.id === castId) ?? null)
    const { blocked } = await window.nais.invoke('queue:enqueue', {
      request: { ...applySceneRequest(buildCastRequest(cast), scene), seed: sceneSeed(0) },
      count: 1
    })
    if (blocked) toast(blocked, 'error')
  },

  regenerateScene: async (sceneId) => {
    const scene = get().scenes.find((s) => s.id === sceneId)
    if (!scene) return
    // 바로 생성과 같이 지금 선택된 출연으로. 다시 뽑기라서 시드 고정이어도 새 시드 —
    // 고정 시드 그대로면 같은 그림이 또 나온다
    const castId = get().activeCastId
    const cast = castId === '' ? null : (get().casts.find((c) => c.id === castId) ?? null)
    await window.nais.invoke('queue:enqueue', {
      request: { ...applySceneRequest(buildCastRequest(cast), scene), seed: randomSeed() },
      count: 1
    })
  },

  ackPendingScenes: async (ids) => {
    if (ids.length === 0) return
    await window.nais.invoke('scenes:clearPendingMany', { ids })
    const done = new Set(ids)
    set((st) => {
      const scenes = st.scenes.map((s) => (done.has(s.id) ? { ...s, pending: false } : s))
      return {
        scenes,
        pendingOnly: st.pendingOnly && scenes.some((s) => s.pending)
      }
    })
  },

  setMemo: async (id, memo) => {
    set((st) => ({
      scenes: st.scenes.map((s) => (s.id === id ? { ...s, memo: memo || undefined } : s))
    }))
    await window.nais.invoke('custom:sceneMemo', { id, memo })
  },

  setTransparent: async (id, on) => {
    set((st) => ({
      scenes: st.scenes.map((s) => (s.id === id ? { ...s, transparent: on || undefined } : s))
    }))
    await window.nais.invoke('custom:sceneTransparent', { id, on })
  },

  setCharacters: async (id, characters) => {
    set((st) => ({
      scenes: st.scenes.map((s) =>
        s.id === id ? { ...s, characters: characters.length > 0 ? characters : undefined } : s
      )
    }))
    await window.nais.invoke('custom:sceneCharacters', { id, characters })
  },

  setReferencesOff: async (id, off) => {
    set((st) => ({
      scenes: st.scenes.map((s) => (s.id === id ? { ...s, referencesOff: off || undefined } : s))
    }))
    await window.nais.invoke('custom:sceneReferencesOff', { id, off })
  },

  // ── 출연(Cast) ──────────────────────────────────────────
  casts: [],
  activeCastId: localStorage.getItem('scene_active_cast') ?? '',
  setActiveCast: (activeCastId) => {
    set({ activeCastId })
    localStorage.setItem('scene_active_cast', activeCastId)
  },
  addCast: (data) => {
    const cast: SceneCast = {
      id: `${Date.now()}${Math.random().toString(36).slice(2, 7)}`,
      color: nextCastColor(get().casts),
      ...data
    }
    set({ casts: [...get().casts, cast] })
    persistCasts()
  },
  updateCast: (id, patch) => {
    set({ casts: get().casts.map((c) => (c.id === id ? { ...c, ...patch } : c)) })
    persistCasts()
  },
  removeCast: (id) => {
    set({ casts: get().casts.filter((c) => c.id !== id) })
    if (get().activeCastId === id) get().setActiveCast('')
    persistCasts()
  },
  reorderCasts: (ids) => {
    const byId = new Map(get().casts.map((c) => [c.id, c]))
    const next = ids.map((id) => byId.get(id)).filter((c): c is SceneCast => !!c)
    if (next.length !== get().casts.length) return // 목록이 어긋나면 무시 (동시 삭제 등)
    set({ casts: next })
    persistCasts()
  }
}))

/** 씬 생성 시드 — 시드 고정을 존중 (고정이면 base+offset, 아니면 랜덤) */
function sceneSeed(offset: number): number {
  const g = useGenerationStore.getState()
  return g.seedLocked && g.request.seed >= 0 ? (g.request.seed + offset) % 4294967296 : randomSeed()
}

/**
 * 출연 배지 색 팔레트 — 사이드바 예약 배지(danger 빨강)와 겹치지 않는 색만.
 * 흰 글자 대비가 나오는 500~600 톤.
 */
export const CAST_COLORS = [
  '#0ea5e9', // sky
  '#10b981', // emerald
  '#8b5cf6', // violet
  '#d97706', // amber
  '#d946ef', // fuchsia
  '#6366f1', // indigo
  '#0d9488', // teal
  '#65a30d' // lime
]

/** 다음 출연 색 — 아직 안 쓴 색 우선, 다 쓰면 순환 */
export function nextCastColor(casts: SceneCast[]): string {
  const used = new Set(casts.map((c) => c.color))
  return CAST_COLORS.find((c) => !used.has(c)) ?? CAST_COLORS[casts.length % CAST_COLORS.length]
}

/** 출연 목록 persist (settings JSON — 디바운스) */
let castsSaveTimer: ReturnType<typeof setTimeout> | undefined
function persistCasts(): void {
  clearTimeout(castsSaveTimer)
  castsSaveTimer = setTimeout(() => {
    void window.nais.invoke('settings:set', {
      key: 'scene_casts',
      value: JSON.stringify(useScenesStore.getState().casts)
    })
  }, 300)
}

/** 출연 목록 복원 — SceneMode 마운트 시 1회 */
let castsLoaded = false
export async function loadCasts(): Promise<void> {
  if (castsLoaded) return
  castsLoaded = true
  const { value } = await window.nais.invoke('settings:get', { key: 'scene_casts' })
  if (!value) return
  try {
    const casts = JSON.parse(value) as SceneCast[]
    if (Array.isArray(casts)) {
      // color 없는 구버전 저장분 백필
      const filled: SceneCast[] = []
      for (const c of casts) filled.push(c.color ? c : { ...c, color: nextCastColor(filled) })
      useScenesStore.setState({ casts: filled })
    }
  } catch {
    // 깨진 저장값은 무시
  }
  // 삭제된 출연이 활성으로 남아있으면 사이드바로
  const st = useScenesStore.getState()
  if (st.activeCastId && !st.casts.some((c) => c.id === st.activeCastId)) st.setActiveCast('')
}

/** [custom] 큐가 멈춘 마지막 이유 — 자동 생성 결과 파일에 취소 이유로 적는다 */
let queueHaltReason: string | null = null
const lastQueueHaltReason = (): string | null => queueHaltReason

/**
 * [custom] 감시 폴더가 바꾼 씬을 1장씩 자동 생성한다 (설정에서 켰을 때만).
 * 지금 화면에 골라 둔 출연·사이드바 설정으로 뽑는다 — 손으로 씬 하나를 생성할 때와 같다.
 * 씬마다의 결과(뽑힘·실패·막힘과 이유)는 씬 JSON 옆의 결과 파일에 남긴다.
 */
async function autoGenerateWatched(
  file: string,
  presetId: number | undefined,
  sceneIds: number[],
  // [custom] MCP가 맡긴 생성은 자동 생성 스위치를 보지 않는다
  force = false
): Promise<void> {
  if (presetId == null || sceneIds.length === 0) return
  const report = (body: WatchGenerationReport): Promise<void> =>
    window.nais.invoke('custom:watchGenerationReport', { file, report: body }).catch(() => {})
  const skip = (reason: string): Promise<void> =>
    report({ done: true, skipped: reason, generated: 0, failed: 0, scenes: [] })
  try {
    const { value } = await window.nais.invoke('settings:get', { key: WATCH_AUTOGEN_KEY })
    if (value !== '1' && !force) return skip('autoGenerateOff')
    const status = await window.nais.invoke('queue:status', undefined)
    const pending = status.items.filter((i) => i.state === 'pending' || i.state === 'generating')
    if (!canAutoGenerate(sceneIds.length, pending.length)) {
      toast(t('ui.customWatchAutoGenSkippedValue', sceneIds.length, WATCH_AUTOGEN_LIMIT), 'error')
      return skip(`overLimit: ${sceneIds.length} + ${pending.length} > ${WATCH_AUTOGEN_LIMIT}`)
    }
    const wanted = new Set(sceneIds)
    const { items } = await window.nais.invoke('scenes:list', { presetId })
    const st = useScenesStore.getState()
    const cast =
      st.activeCastId === '' ? null : (st.casts.find((c) => c.id === st.activeCastId) ?? null)
    const base = buildCastRequest(cast)
    const jobs = items
      .filter((scene) => wanted.has(scene.id))
      .map((scene) => ({
        scene: scene.name,
        request: { ...applySceneRequest(base, scene), seed: sceneSeed(0) },
        // [custom] 결과 파일에 인페인트·인물 수를 같이 적는다
        ...(scene.img2img?.mask ? { inpaint: true } : {}),
        ...(scene.characters?.length ? { characters: scene.characters.length } : {})
      }))
    if (jobs.length > 0) toast(t('ui.customWatchAutoGenStartedValue', jobs.length), 'info')
    const done = await runWatchGeneration(jobs, {
      enqueue: (request) => window.nais.invoke('queue:enqueue', { request, count: 1 }),
      status: () => window.nais.invoke('queue:status', undefined),
      report,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      haltReason: lastQueueHaltReason
    })
    if (done.failed > 0)
      toast(t('ui.customWatchAutoGenFailedValue', file, done.generated, done.failed), 'error')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    toast(message, 'error')
    await skip(`error: ${message}`)
  }
}

/**
 * 씬 생성 완료 이벤트 바인딩 (목록 썸네일/개수 + 열린 상세 이미지 갱신).
 * 대량 배치 시 이벤트가 쏟아지므로 디바운스로 DB 부하·리렌더를 줄인다.
 */
export function bindSceneEvents(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let reloadSelected = false
  const offImages = window.nais.on('scenes:changed', ({ sceneId, filePath }) => {
    const st = useScenesStore.getState()
    // 완료 즉시 카드 낙관적 갱신 — 스트리밍 프레임이 사라진 뒤 옛 썸네일이 튀는 것 방지.
    // 새 원본을 바로 표시(thumbnailUrl 비워 thumbnailPath로 폴백), load()가 곧 정식 썸네일로 대체.
    st.setSceneThumb(sceneId, filePath)
    if (st.selectedId === sceneId) reloadSelected = true
    clearTimeout(timer)
    timer = setTimeout(() => {
      const s = useScenesStore.getState()
      void s.load()
      if (reloadSelected && s.selectedId != null) void s.loadImages(s.selectedId, true)
      reloadSelected = false
    }, 300)
  })
  const offReservations = window.nais.on('scenes:reservationsChanged', () => {
    // Reservation-only changes must not increment image counts or replace thumbnails.
    void useScenesStore.getState().load()
  })
  // [custom] 큐가 멈춘 이유를 기억해 둔다 (자동 생성 결과 파일용)
  const offWatchHalt = window.nais.on('queue:halted', ({ reason }) => {
    queueHaltReason = reason
  })
  // [custom] 감시 폴더가 파일을 불러옴 — 결과를 알리고 목록을 다시 읽는다
  const offWatch = window.nais.on('custom:watchImported', (event) => {
    if (!event.ok) {
      const reason = t(WATCH_FAILURE_TEXT[event.reason ?? 'readError'])
      toast(t('ui.customWatchFailedValue', event.file, reason), 'error')
      return
    }
    const counts = [
      event.file,
      event.presetName ?? '',
      event.added ?? 0,
      event.updated ?? 0,
      event.unchanged ?? 0
    ] as const
    const memos = event.memos ?? 0
    const skipped = event.skipped ?? 0
    toast(
      // 메모가 바뀌었거나 이름이 맞는 씬을 못 찾았을 때만 그 수까지 보인다
      memos > 0 || skipped > 0
        ? t('ui.customWatchImportedMemoValue', ...counts, memos, skipped)
        : t('ui.customWatchImportedValue', ...counts),
      'success'
    )
    const st = useScenesStore.getState()
    void (event.presetCreated ? st.loadPresets() : Promise.resolve()).then(() => st.load())
    void autoGenerateWatched(event.file, event.presetId, event.sceneIds ?? [])
  })
  // [custom] MCP가 맡긴 생성
  const offMcp = window.nais.on('custom:mcpGenerate', ({ file, presetId, sceneIds }) => {
    void autoGenerateWatched(file, presetId, sceneIds, true)
  })
  // [custom] 감시 폴더의 요청 파일을 처리함 (Claude가 넣은 대표 세트 받기 요청 등)
  const offRequest = window.nais.on('custom:watchRequestDone', (event) => {
    for (const result of event.exports)
      toast(
        t('ui.customRequestDoneValue', event.file, topSetSummary(result)),
        result.failed > 0 ? 'error' : 'success'
      )
    // 요청 파일로 자동 생성을 켜거나 끔 — 값은 이미 저장됐으니 버튼·설정 화면만 맞춘다
    if (event.autoGenerate !== undefined) {
      useAutoGenStore.getState().sync(event.autoGenerate)
      toast(
        t(
          event.autoGenerate ? 'ui.customRequestAutoGenOnValue' : 'ui.customRequestAutoGenOffValue',
          event.file
        ),
        'info'
      )
    }
    // 요청 파일로 씬을 치우거나 이름을 바꿈 — 프리셋 목록과 씬 목록을 새로 읽는다
    if (event.removed && event.removed.scenes.length > 0) {
      const scenes = useScenesStore.getState()
      void scenes.loadPresets().then(() => scenes.load())
      toast(
        t(
          'ui.customRequestScenesRemovedValue',
          event.removed.preset,
          event.removed.scenes.length,
          event.removed.to
        ),
        'success'
      )
    }
    // [custom] 요청 파일로 미생성 표시를 끄거나 대표 그림을 바꿈 — 씬 목록을 새로 읽는다
    if (
      (event.cleared?.scenes.length ?? 0) > 0 ||
      (event.covers?.set.length ?? 0) > 0 ||
      (event.keepCover?.pinned?.length ?? 0) > 0 ||
      (event.pushedBack?.scenes.length ?? 0) > 0
    )
      void useScenesStore.getState().load()
    // [custom] 요청으로 씬을 복사함 — 새 프리셋이 생겼을 수 있어 프리셋 목록부터 새로 읽는다
    if (event.copied && event.copied.scenes.length > 0) {
      const scenes = useScenesStore.getState()
      void scenes.loadPresets().then(() => scenes.load())
      toast(
        t(
          'ui.customRequestScenesCopiedValue',
          event.copied.to,
          event.copied.scenes.length,
          event.copied.imageCount
        ),
        'success'
      )
    }
    if (event.pushedBack && event.pushedBack.scenes.length > 0)
      toast(
        t(
          'ui.customRequestPushedBackValue',
          event.pushedBack.preset,
          event.pushedBack.scenes.length
        ),
        'success'
      )
    if (event.renamed?.applied) {
      const scenes = useScenesStore.getState()
      if (event.renamed.presetId === scenes.activePresetId) void scenes.load()
      toast(
        t('ui.customRequestScenesRenamedValue', event.renamed.preset, event.renamed.scenes.length),
        'success'
      )
    }
    // 요청 파일로 씬을 번호순 정렬 — 보고 있는 프리셋이면 목록을 새로 읽는다
    for (const sorted of event.sorted ?? []) {
      const scenes = useScenesStore.getState()
      if (sorted.presetId === scenes.activePresetId && sorted.moved > 0) void scenes.load()
      toast(
        t(
          sorted.moved > 0 ? 'ui.customRequestSortedValue' : 'ui.customRequestSortedSameValue',
          sorted.preset,
          sorted.moved
        ),
        'success'
      )
    }
    // 요청 파일로 조각을 고침 — 조각 화면을 새로 읽는다
    if (event.fragments) {
      const f = event.fragments
      if (f.created + f.updated > 0) void useFragmentsStore.getState().load()
      void useFragmentNegativeStore.getState().hydrate() // 요청이 네거 짝을 바꿨을 수 있다
      toast(
        t('ui.customRequestFragmentsDoneValue', event.file, f.updated, f.created, f.unchanged),
        'success'
      )
      if (f.missing.length > 0)
        toast(t('ui.customRequestFragmentsMissingValue', event.file, f.missing.join(', ')), 'info')
    }
    if (event.errors.length > 0)
      toast(t('ui.customRequestFailedValue', event.file, event.errors.join(' / ')), 'error')
  })
  return () => {
    clearTimeout(timer)
    offImages()
    offReservations()
    offWatchHalt()
    offWatch()
    offMcp()
    offRequest()
  }
}
