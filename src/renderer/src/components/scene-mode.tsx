import {
  CheckCheck,
  CircleDashed,
  CalendarPlus,
  CalendarX,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  Grid2x2,
  FolderMinus,
  FolderPlus,
  Copy,
  Download,
  FileDown,
  FileUp,
  FolderArchive,
  FolderOpen,
  ImageOff,
  ImagePlus,
  Loader2,
  Minus,
  MoreVertical,
  Pencil,
  Plus,
  RectangleHorizontal,
  RectangleVertical,
  ScanEye,
  SlidersHorizontal,
  Square,
  Trash2,
  UsersRound,
  StickyNote
} from 'lucide-react'
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent
} from '@dnd-kit/core'
import { arrayMove, rectSortingStrategy, SortableContext, useSortable } from '@dnd-kit/sortable'
import { AnimatePresence, motion } from 'motion/react'
import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties
} from 'react'
import type { IpcInvokeMap, Scene, SceneCast } from '@shared/types'
import { RESOLUTIONS, imageUrl, thumbnailFallback } from '../lib/constants'
import { useT } from '../lib/i18n'
import { useGenerationStore } from '../stores/generation-store'
import { loadCasts, useScenesStore } from '../stores/scenes-store'
import { useResolutionsStore } from '../stores/resolutions-store'
import { askConfirm, askText } from '../stores/dialog-store'
import { toast } from '../stores/toast-store'
import { cn } from '../lib/utils'
import { ReserveCount } from './reserve-count'
import { SceneCastDialog } from './scene-cast-dialog'
import { SceneDetail } from './scene-detail'
import { SceneReview } from './custom-scene-review'
import { useTouchMode } from '../lib/custom-touch-mode'
import { groupPresets } from '../lib/custom-preset-folders'
import { usePresetFolderStore } from '../stores/custom-preset-folder-store'
import { PresetFolderPicker } from './custom-preset-folder-picker'
import { TopSetButton } from './custom-top-set'
import { AutoCensorButton } from './custom-auto-censor'
import { noteSceneCardClick, useSceneCardDoubleClick } from '../lib/custom-scene-double-click'
import { SortableList, SortableRow } from './sortable-list'
import { Button } from './ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from './ui/context-menu'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { useSortActivation } from '../lib/custom-touch-mode'
import {
  sceneIdsFromKey,
  useGeneratingSceneKey,
  useSceneFrame
} from '../stores/custom-parallel-store'

export function SceneMode(): React.JSX.Element {
  const scenes = useScenesStore((s) => s.scenes)
  const selectedId = useScenesStore((s) => s.selectedId)
  const loadPresets = useScenesStore((s) => s.loadPresets)
  useSceneCardDoubleClick() // [custom] 카드 더블클릭(더블탭) = 그 씬부터 검수 모드

  useEffect(() => {
    void loadPresets()
    void loadCasts() // 출연 목록 복원 (1회)
  }, [loadPresets])

  const selected = scenes.find((s) => s.id === selectedId) ?? null
  if (selected) return <SceneDetail scene={selected} />
  return <SceneGrid />
}

/** NAIS2식 프리셋 드롭다운 — 현재 프리셋 표시 + 전환/추가/이름변경/삭제 */
export function PresetDropdown(): React.JSX.Element {
  const presets = useScenesStore((s) => s.presets)
  const activePresetId = useScenesStore((s) => s.activePresetId)
  const setActivePreset = useScenesStore((s) => s.setActivePreset)
  const createPreset = useScenesStore((s) => s.createPreset)
  const renamePreset = useScenesStore((s) => s.renamePreset)
  const deletePreset = useScenesStore((s) => s.deletePreset)
  // [custom] 폴더 — 같은 폴더의 프리셋을 한 묶음으로 보여 준다
  const folders = usePresetFolderStore((s) => s.folders)
  const collapsed = usePresetFolderStore((s) => s.collapsed)
  const toggleFolder = usePresetFolderStore((s) => s.toggle)
  const setFolder = usePresetFolderStore((s) => s.setFolder)
  const renameFolder = usePresetFolderStore((s) => s.rename)
  const moveInList = usePresetFolderStore((s) => s.move)
  const reorderInFolders = usePresetFolderStore((s) => s.reorder)
  const autoGroup = usePresetFolderStore((s) => s.autoGroup)
  const groups = groupPresets(presets, folders)
  const stepPreset = useScenesStore((s) => s.stepPreset)
  const touchMode = useTouchMode()
  const [open, setOpen] = useState(false)
  const t = useT()

  const active = presets.find((p) => p.id === activePresetId)

  // 프리셋 선택 + 닫기 — 닫기를 먼저 (선택의 store 재렌더가 끼어들기 전에 확정) (B9)
  const choose = (id: number): void => {
    setOpen(false)
    void setActivePreset(id)
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          {/* [custom] 이름 길이만큼 늘어난다 (아주 길 때만 줄임) — 잘린 이름은 마우스를 올리면 다 보인다 */}
          <button
            title={active?.name}
            className="flex h-8 min-w-52 max-w-[min(32rem,60vw)] shrink-0 items-center gap-1.5 rounded-md border border-line bg-paper px-2.5 text-[13px] font-medium hover:bg-surface-2"
          >
            <span className="min-w-0 flex-1 truncate text-left">
              {active?.name ?? t('ui.preset')}
            </span>
            <ChevronDown size={14} className="shrink-0 text-muted" />
          </button>
        </PopoverTrigger>
        {/* [custom] 목록은 가장 긴 이름에 맞춰 넓어진다 */}
        <PopoverContent
          align="start"
          className="w-max min-w-[var(--radix-popover-trigger-width)] max-w-[min(40rem,90vw)] p-1"
        >
          <div className="max-h-[min(26rem,60vh)] overflow-y-auto overflow-x-hidden no-scrollbar">
            {/* 드래그로 순서 변경 */}
            <SortableList
              ids={presets.map((p) => p.id)}
              onReorder={(ids) => void reorderInFolders(ids)}
            >
              {groups.map((group, groupIndex) => {
                const row = (
                  p: (typeof presets)[number],
                  first: boolean,
                  last: boolean,
                  inFolder: boolean
                ): React.JSX.Element => (
                  <SortableRow
                    key={p.id}
                    id={p.id}
                    className={cn('group gap-1', inFolder && 'pl-4')}
                    onTap={() => choose(p.id)}
                  >
                    <div
                      onClick={() => choose(p.id)}
                      className={cn(
                        'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]',
                        p.id === activePresetId && 'font-semibold text-accent-ink'
                      )}
                    >
                      <span className="truncate" title={p.name}>
                        {p.name}
                      </span>
                    </div>
                    {/* [custom] 한 칸씩 자리 옮기기 — 끌기 어려운 화면(터치·원격)에서는 늘 보인다 */}
                    {presets.length > 1 &&
                      ([-1, 1] as const).map((dir) => (
                        <button
                          key={dir}
                          className={cn(
                            'shrink-0 rounded p-1 text-faint hover:text-ink disabled:pointer-events-none',
                            touchMode
                              ? 'disabled:opacity-25'
                              : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-hover:disabled:opacity-25'
                          )}
                          disabled={dir < 0 ? first : last}
                          onClick={() => void moveInList(p.id, dir)}
                          title={t(dir < 0 ? 'ui.customPresetMoveUp' : 'ui.customPresetMoveDown')}
                          aria-label={t(
                            dir < 0 ? 'ui.customPresetMoveUp' : 'ui.customPresetMoveDown'
                          )}
                        >
                          {dir < 0 ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        </button>
                      ))}
                    <PresetFolderPicker presetId={p.id} always={touchMode} />
                    <button
                      className="shrink-0 rounded p-1 text-faint opacity-0 hover:text-ink group-hover:opacity-100"
                      onClick={async () => {
                        const name = await askText(t('ui.presetName'), p.name)
                        if (name) void renamePreset(p.id, name)
                      }}
                      title={t('ui.rename')}
                      aria-label={t('ui.rename')}
                    >
                      <Pencil size={12} />
                    </button>
                    {presets.length > 1 && (
                      <button
                        className="shrink-0 rounded p-1 text-faint opacity-0 hover:text-danger-ink group-hover:opacity-100"
                        onClick={async () => {
                          if (
                            await askConfirm(t('ui.deletePreset'), {
                              message: t('ui.deletesTheValuePresetAndAllScenesInIt', p.name),
                              confirmLabel: t('ui.delete'),
                              danger: true
                            })
                          )
                            void deletePreset(p.id)
                        }}
                        title={t('ui.delete')}
                        aria-label={t('ui.delete')}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </SortableRow>
                )
                if (group.folder === null)
                  return row(
                    group.presets[0],
                    groupIndex === 0,
                    groupIndex === groups.length - 1,
                    false
                  )
                const folder = group.folder
                const closed = collapsed.includes(folder)
                const holdsActive = group.presets.some((p) => p.id === activePresetId)
                return (
                  <Fragment key={`folder:${folder}`}>
                    {/* [custom] 폴더 줄 — 누르면 접고 편다 */}
                    <div className="group flex items-center gap-1 rounded-md hover:bg-surface-2">
                      <button
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left text-[13px] font-semibold',
                          holdsActive && closed ? 'text-accent-ink' : 'text-muted'
                        )}
                        aria-expanded={!closed}
                        onClick={() => toggleFolder(folder)}
                      >
                        {closed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <Folder size={13} className="shrink-0" />
                        <span className="truncate" title={folder}>
                          {folder}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] font-normal opacity-70">
                          {group.presets.length}
                        </span>
                      </button>
                      {([-1, 1] as const).map((dir) => (
                        <button
                          key={dir}
                          className={cn(
                            'shrink-0 rounded p-1 text-faint hover:text-ink disabled:pointer-events-none',
                            touchMode
                              ? 'disabled:opacity-25'
                              : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-hover:disabled:opacity-25'
                          )}
                          disabled={dir < 0 ? groupIndex === 0 : groupIndex === groups.length - 1}
                          onClick={() => void moveInList(folder, dir)}
                          title={t(dir < 0 ? 'ui.customPresetMoveUp' : 'ui.customPresetMoveDown')}
                          aria-label={t(
                            dir < 0 ? 'ui.customPresetMoveUp' : 'ui.customPresetMoveDown'
                          )}
                        >
                          {dir < 0 ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        </button>
                      ))}
                      <button
                        className={cn(
                          'shrink-0 rounded p-1 text-faint hover:text-ink',
                          !touchMode &&
                            'opacity-0 focus-visible:opacity-100 group-hover:opacity-100'
                        )}
                        onClick={async () => {
                          const name = await askText(t('ui.customPresetFolderName'), folder)
                          if (name) void renameFolder(folder, name)
                        }}
                        title={t('ui.rename')}
                        aria-label={t('ui.rename')}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className={cn(
                          'shrink-0 rounded p-1 text-faint hover:text-ink',
                          !touchMode &&
                            'opacity-0 focus-visible:opacity-100 group-hover:opacity-100'
                        )}
                        onClick={() =>
                          void setFolder(
                            group.presets.map((p) => p.id),
                            null
                          )
                        }
                        title={t('ui.customPresetFolderDissolve')}
                        aria-label={t('ui.customPresetFolderDissolve')}
                      >
                        <FolderMinus size={12} />
                      </button>
                    </div>
                    {!closed &&
                      group.presets.map((p, i) =>
                        row(p, i === 0, i === group.presets.length - 1, true)
                      )}
                  </Fragment>
                )
              })}
            </SortableList>
          </div>
          <div className="my-1 h-px bg-line" />
          <button
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-accent-ink hover:bg-surface-2"
            onClick={async () => {
              const name = await askText(t('ui.newPresetName'), t('ui.newPreset'))
              if (name) void createPreset(name)
            }}
          >
            <Plus size={14} /> {t('ui.newPreset')}
          </button>
          {/* [custom] 이름의 첫 낱말이 같은 프리셋끼리 폴더로 */}
          <button
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-muted hover:bg-surface-2 hover:text-ink"
            title={t('ui.customPresetFolderAutoHint')}
            onClick={async () => {
              const count = await autoGroup()
              toast(
                count > 0
                  ? t('ui.customPresetFolderAutoDoneValue', count)
                  : t('ui.customPresetFolderAutoNone'),
                count > 0 ? 'success' : 'info'
              )
            }}
          >
            <FolderPlus size={14} /> {t('ui.customPresetFolderAuto')}
          </button>
        </PopoverContent>
      </Popover>
      {/* [custom] 이전·다음 프리셋으로 바로 넘기기 */}
      {presets.length > 1 && (
        <div className="flex shrink-0 flex-col">
          {([-1, 1] as const).map((dir) => {
            const index = presets.findIndex((p) => p.id === activePresetId)
            return (
              <button
                key={dir}
                className="grid h-4 w-6 place-items-center rounded text-muted hover:bg-surface-2 hover:text-ink disabled:pointer-events-none disabled:opacity-25"
                disabled={dir < 0 ? index <= 0 : index >= presets.length - 1}
                onClick={() => void stepPreset(dir)}
                title={t(dir < 0 ? 'ui.customPresetPrevious' : 'ui.customPresetNext')}
                aria-label={t(dir < 0 ? 'ui.customPresetPrevious' : 'ui.customPresetNext')}
              >
                {dir < 0 ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            )
          })}
        </div>
      )}
    </>
  )
}

/**
 * 출연 셀렉터 — 예약(+)이 어느 출연으로 기록될지 선택.
 * "사이드바 설정" = 기본 동작 (지금까지와 동일), 출연 선택 시 그 구성으로 예약/생성.
 */
function CastSelector(): React.JSX.Element {
  const casts = useScenesStore((s) => s.casts)
  const activeCastId = useScenesStore((s) => s.activeCastId)
  const setActiveCast = useScenesStore((s) => s.setActiveCast)
  const removeCast = useScenesStore((s) => s.removeCast)
  const reorderCasts = useScenesStore((s) => s.reorderCasts)
  const [open, setOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const t = useT()

  const active = casts.find((c) => c.id === activeCastId)
  const label = active ? active.name || t('ui.unnamed') : t('ui.sidebarSettings')

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            className={cn(
              'flex h-8 max-w-44 items-center gap-1.5 rounded-md border px-2.5 text-[12.5px] font-medium',
              !active && 'border-line bg-paper text-muted hover:bg-surface-2'
            )}
            style={
              active
                ? {
                    borderColor: `${active.color}80`,
                    backgroundColor: `${active.color}1f`,
                    color: active.color
                  }
                : undefined
            }
            title={t('ui.castQueueWillBeRecordedWithThisCast')}
          >
            <UsersRound size={13} className="shrink-0" />
            <span className="min-w-0 truncate">{label}</span>
            <ChevronDown size={13} className="shrink-0 opacity-60" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-56 p-1">
          <button
            className={cn(
              'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-surface-2',
              !active && 'font-semibold text-accent-ink'
            )}
            onClick={() => {
              setActiveCast('')
              setOpen(false)
            }}
          >
            <span className="size-2.5 shrink-0 rounded-full bg-danger" />
            {t('ui.sidebarSettings')}
          </button>
          {/* 많아져도 화면을 뚫지 않게 스크롤 + 드래그 정렬 (프리셋 드롭다운과 동일 패턴) */}
          <div className="max-h-[min(26rem,60vh)] overflow-y-auto overflow-x-hidden no-scrollbar">
            <SortableList ids={casts.map((c) => c.id)} onReorder={reorderCasts}>
              {casts.map((c) => (
                <SortableRow
                  key={c.id}
                  id={c.id}
                  className="group gap-1"
                  onTap={() => {
                    setActiveCast(c.id)
                    setOpen(false)
                  }}
                >
                  <div
                    className={cn(
                      'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]',
                      c.id === activeCastId && 'font-semibold text-accent-ink'
                    )}
                  >
                    <span
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: c.color }}
                    />
                    <span className="min-w-0 flex-1 truncate">{c.name || t('ui.unnamed')}</span>
                    <span className="shrink-0 font-mono text-[10px] text-faint">
                      {c.characterIds.length > 0 && `👤${c.characterIds.length}`}
                    </span>
                  </div>
                  <button
                    className="shrink-0 rounded p-1 text-faint opacity-0 hover:text-danger-ink group-hover:opacity-100"
                    onClick={async () => {
                      if (
                        await askConfirm(t('ui.deleteCast'), {
                          message: t(
                            'ui.deletesTheValueCastItsRemainingQueuedImagesWillBeExcludedFromRuns',
                            c.name || t('ui.unnamed')
                          ),
                          confirmLabel: t('ui.delete'),
                          danger: true
                        })
                      )
                        removeCast(c.id)
                    }}
                    title={t('ui.deleteCast')}
                    aria-label={t('ui.deleteCast')}
                  >
                    <Trash2 size={12} />
                  </button>
                </SortableRow>
              ))}
            </SortableList>
          </div>
          <div className="my-1 h-px bg-line" />
          <button
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-accent-ink hover:bg-surface-2"
            onClick={() => {
              setOpen(false)
              setTimeout(() => setManageOpen(true), 0) // 팝오버 dismiss 레이스 회피
            }}
          >
            <SlidersHorizontal size={13} /> {t('ui.manageCasts')}
          </button>
        </PopoverContent>
      </Popover>
      {manageOpen && <SceneCastDialog onClose={() => setManageOpen(false)} />}
    </>
  )
}

/** 아이콘 버튼 + 툴팁 */
function IconBtn({
  icon,
  tip,
  active,
  onClick
}: {
  icon: React.ReactNode
  tip: string
  active?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={onClick}
          aria-label={tip}
          aria-pressed={active === undefined ? undefined : active}
          className={cn(
            'grid size-8 place-items-center rounded-md transition-colors',
            active ? 'bg-accent text-on-accent' : 'text-muted hover:bg-surface-2 hover:text-ink'
          )}
        >
          {icon}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

// 씬 그리드 스크롤 위치 — 다른 페이지/씬 상세를 다녀와도 위치 복원 (언마운트돼도 유지)
let savedGridScroll = 0

function SceneGrid(): React.JSX.Element {
  const scenes = useScenesStore((s) => s.scenes)
  const activePresetId = useScenesStore((s) => s.activePresetId)
  const create = useScenesStore((s) => s.create)
  const editMode = useScenesStore((s) => s.editMode)
  const setEditMode = useScenesStore((s) => s.setEditMode)
  const columns = useScenesStore((s) => s.columns)
  const setColumns = useScenesStore((s) => s.setColumns)
  const cardOrientation = useScenesStore((s) => s.cardOrientation)
  const setCardOrientation = useScenesStore((s) => s.setCardOrientation)
  const adjustReserveAll = useScenesStore((s) => s.adjustReserveAll)
  const clearReserveAll = useScenesStore((s) => s.clearReserveAll)
  const adjustReserveScenes = useScenesStore((s) => s.adjustReserveScenes)
  const reorder = useScenesStore((s) => s.reorder)
  const t = useT()

  // 스크롤 위치 복원 — 마운트 직후 + 씬 목록이 늦게 로드된 경우 한 번 더
  const scrollRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = savedGridScroll
  }, [])
  useEffect(() => {
    const el = scrollRef.current
    if (el && savedGridScroll > 0 && el.scrollTop === 0) el.scrollTop = savedGridScroll
  }, [scenes.length])

  // 드래그 재정렬 (5px 이동해야 시작 — 클릭과 구분).
  // DragOverlay 사용: 드래그 중엔 가벼운 클론이 커서를 따라가고 원본은 숨겨 프레임 저하 방지
  const sensors = useSensors(
    // [custom] 터치·원격 모드에서는 길게 누른 뒤에만 자리 이동 시작
    useSensor(PointerSensor, { activationConstraint: useSortActivation(5) })
  )
  const [dragScene, setDragScene] = useState<Scene | null>(null)
  // [custom] 변경 후 미생성 씬만 보기. 걸러 보는 동안에는 순서 바꾸기를 막는다 (부분 목록 기준 재정렬 방지)
  const pendingOnly = useScenesStore((s) => s.pendingOnly)
  const setPendingOnly = useScenesStore((s) => s.setPendingOnly)
  const pendingCount = scenes.filter((s) => s.pending).length
  // [custom] 자동칠만 보기 — 보는 동안 확인한 씬도 남긴다
  const autoOnly = useScenesStore((s) => s.autoOnly)
  const autoSeen = useScenesStore((s) => s.autoSeen)
  const shownScenes =
    pendingOnly || autoOnly
      ? scenes.filter(
          (s) => (!pendingOnly || s.pending) && (!autoOnly || s.autoCensor || autoSeen.has(s.id))
        )
      : scenes

  // [custom] 히스토리의 '씬 위치로 이동' — 그 씬 카드가 보이게 스크롤하고 잠깐 강조한다
  const focusSceneId = useScenesStore((s) => s.focusSceneId)
  const clearFocusScene = useScenesStore((s) => s.clearFocusScene)
  const reviewSceneId = useScenesStore((s) => s.reviewSceneId)
  // 목록에 아직 없으면(프리셋 전환 직후) 로드된 뒤 다시 실행된다. 미생성만 보기에 가려진 씬이면
  // goToScene이 필터를 먼저 끈다
  const focusTargetId = shownScenes.find((s) => s.id === focusSceneId)?.id
  useEffect(() => {
    if (focusTargetId == null) return
    const frame = requestAnimationFrame(() =>
      scrollRef.current
        ?.querySelector(`[data-scene-id="${focusTargetId}"]`)
        ?.scrollIntoView({ block: 'center' })
    )
    const timer = setTimeout(clearFocusScene, 2500)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [focusTargetId, clearFocusScene])
  const onDragStart = (e: DragStartEvent): void => {
    setDragScene(scenes.find((s) => `scene-${s.id}` === e.active.id) ?? null)
  }
  const onDragEnd = (e: DragEndEvent): void => {
    setDragScene(null)
    const { active, over } = e
    if (pendingOnly) return
    if (!over || active.id === over.id) return
    const ids = scenes.map((s) => `scene-${s.id}`)
    const from = ids.indexOf(String(active.id))
    const to = ids.indexOf(String(over.id))
    if (from < 0 || to < 0) return
    void reorder(arrayMove(scenes, from, to).map((s) => s.id))
  }

  // Streaming: only the scene being generated. The card subscribes to the preview frame itself,
  // so per-step frames re-render that one card instead of the whole sortable grid
  // [custom] 동시 생성이면 여러 씬을 함께 뽑는다 — 문자열 키라 단계마다 그리드를 다시 그리지 않는다
  const generatingSceneKey = useGeneratingSceneKey()
  const generatingSceneIds = useMemo(
    () => sceneIdsFromKey(generatingSceneKey),
    [generatingSceneKey]
  )

  // [custom] 일괄 확인 — 이 프리셋의 미생성 표시를 모두 끈다 (그림은 그대로, 다음 변경 때 다시 켜짐)
  const ackPendingScenes = useScenesStore((s) => s.ackPendingScenes)
  async function ackAllPending(): Promise<void> {
    const ids = scenes.filter((s) => s.pending).map((s) => s.id)
    if (ids.length === 0) {
      toast(t('ui.customAckAllPendingNone'), 'info')
      return
    }
    const ok = await askConfirm(t('ui.customAckAllPendingTitleValue', ids.length), {
      message: t('ui.customAckAllPendingMessage'),
      confirmLabel: t('ui.customAckAllPendingConfirm')
    })
    if (!ok) return
    try {
      await ackPendingScenes(ids)
      toast(t('ui.customAckAllPendingDoneValue', ids.length), 'success')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    }
  }

  async function exportJson(): Promise<void> {
    await window.nais.invoke('scenes:exportJson', { presetId: activePresetId })
  }
  async function importJson(): Promise<void> {
    let result: IpcInvokeMap['scenes:importJson']['res']
    try {
      result = await window.nais.invoke('scenes:importJson', { presetId: activePresetId })
    } catch (e) {
      toast(t('ui.sceneImportFailedValue', e instanceof Error ? e.message : String(e)), 'error')
      return
    }
    if (result.canceled) return
    if (result.unrecognized) toast(t('ui.unrecognizedSceneJson'), 'error')
    else if (result.memos || result.skipped) {
      // [custom] 메모가 바뀌었거나 메모 줄의 씬을 못 찾았으면 그 수까지 알린다
      toast(
        t('ui.customImportedMemoValue', result.count, result.memos ?? 0, result.skipped ?? 0),
        result.count > 0 ? 'success' : 'info'
      )
      if (result.count > 0) void useScenesStore.getState().load()
    } else if (result.count > 0) {
      toast(t('ui.importedValueScenes', result.count), 'success')
      void useScenesStore.getState().load()
    } else toast(t('ui.noScenesToImport'), 'info')
  }
  async function exportZip(): Promise<void> {
    await window.nais.invoke('scenes:exportZip', { presetId: activePresetId })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-surface">
      {/* 툴바 — 한 행: 프리셋 드롭다운 + 아이콘(툴팁). [custom] 좁으면 두 줄로 (Claude 창을 열어도 잘리지 않게) */}
      <div className="flex flex-wrap items-center gap-1 border-b border-line px-2 py-1.5">
        <PresetDropdown />
        <CastSelector />
        <div className="mx-1 h-5 w-px bg-line" />
        <IconBtn icon={<FileDown size={16} />} tip={t('ui.exportJson')} onClick={exportJson} />
        <IconBtn icon={<FileUp size={16} />} tip={t('ui.importJson')} onClick={importJson} />
        <IconBtn
          icon={<FolderArchive size={16} />}
          tip={t('ui.exportZip')}
          onClick={() => void exportZip()}
        />
        {/* [custom] 대표 세트 받기 — 씬마다 대표 이미지 1장씩 폴더로 */}
        <TopSetButton presetId={activePresetId} />
        <IconBtn
          icon={<Pencil size={16} />}
          tip={t('ui.editMode')}
          active={editMode}
          onClick={() => setEditMode(!editMode)}
        />
        <IconBtn
          icon={<CircleDashed size={16} />}
          tip={t('ui.showOnlyNotGeneratedValue', pendingCount)}
          active={pendingOnly}
          onClick={() => setPendingOnly(!pendingOnly)}
        />
        {/* [custom] 일괄 확인 — 미생성 표시를 한 번에 끈다 (씬마다 우클릭하기 어려운 원격·터치용) */}
        <IconBtn
          icon={<CheckCheck size={16} />}
          tip={t('ui.customAckAllPendingValue', pendingCount)}
          onClick={() => void ackAllPending()}
        />
        {/* [custom] 전체 딸깍 — 검열 태그가 있는 씬의 대표 이미지를 학습한 모델로 한 번에 칠한다 */}
        <AutoCensorButton presetId={activePresetId} />

        <div className="flex-1" />

        <IconBtn
          icon={<CalendarPlus size={16} />}
          // [custom] 미생성만 보는 중에는 보이는 씬(미생성)에만 예약한다
          tip={
            pendingOnly ? t('ui.customQueue1ForPendingValue', pendingCount) : t('ui.queue1ForAll')
          }
          onClick={() =>
            void (pendingOnly
              ? adjustReserveScenes(
                  shownScenes.map((s) => s.id),
                  1
                )
              : adjustReserveAll(1))
          }
        />
        <IconBtn
          icon={<CalendarX size={16} />}
          tip={t('ui.cancelAllQueued')}
          onClick={() => void clearReserveAll()}
        />
        <div className="mx-1 h-5 w-px bg-line" />
        {/* 카드 비율: 세로/가로/정사각 (해상도와 무관하게 고정) */}
        <IconBtn
          icon={
            cardOrientation === 'portrait' ? (
              <RectangleVertical size={16} />
            ) : cardOrientation === 'landscape' ? (
              <RectangleHorizontal size={16} />
            ) : (
              <Square size={16} />
            )
          }
          tip={
            cardOrientation === 'portrait'
              ? t('ui.portraitCardsClickLandscape')
              : cardOrientation === 'landscape'
                ? t('ui.landscapeCardsClickSquare')
                : t('ui.squareCardsClickPortrait')
          }
          onClick={() =>
            setCardOrientation(
              cardOrientation === 'portrait'
                ? 'landscape'
                : cardOrientation === 'landscape'
                  ? 'square'
                  : 'portrait'
            )
          }
        />
        {/* 열 수 (2~5) */}
        <div
          role="group"
          aria-label={t('ui.cardColumns')}
          className="flex items-center gap-0.5 rounded-md bg-surface-2 p-0.5"
        >
          {[2, 3, 4, 5].map((n) => (
            <button
              key={n}
              onClick={() => setColumns(n)}
              aria-label={t('ui.columnCount', n)}
              aria-pressed={columns === n}
              className={cn(
                'grid h-6 w-6 place-items-center rounded text-[12px] font-medium transition-colors',
                columns === n ? 'bg-paper text-ink shadow-sm' : 'text-muted hover:text-ink'
              )}
            >
              {n}
            </button>
          ))}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {editMode && (
          <motion.div
            key="bulkbar"
            className="overflow-hidden"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
            <BulkBar />
          </motion.div>
        )}
      </AnimatePresence>

      {/* 카드 그리드 (열 수만큼 폭에 꽉 차게). scrollbar-gutter로 스크롤바 등장 시 밀림 방지 */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          savedGridScroll = e.currentTarget.scrollTop
        }}
        className="min-h-0 flex-1 overflow-y-auto p-3 no-scrollbar"
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={onDragStart}
          onDragCancel={() => setDragScene(null)}
          onDragEnd={onDragEnd}
        >
          <SortableContext
            items={shownScenes.map((s) => `scene-${s.id}`)}
            strategy={rectSortingStrategy}
          >
            <div
              className="grid gap-3"
              style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
            >
              {shownScenes.map((scene) => (
                <SceneCard
                  key={scene.id}
                  scene={scene}
                  generating={generatingSceneIds.has(scene.id)}
                />
              ))}
              <button
                onClick={() => void create(t('ui.newScene'))}
                className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-line text-faint transition hover:text-accent-ink"
                style={{ aspectRatio: CARD_ASPECT[cardOrientation] }}
              >
                <Plus size={22} />
                <span className="text-[12px]">{t('ui.addScene')}</span>
              </button>
            </div>
          </SortableContext>
          {/* 드래그 중 커서를 따라가는 가벼운 클론 (원본은 숨김) */}
          <DragOverlay dropAnimation={null}>
            {dragScene && (
              <div
                className="relative overflow-hidden rounded-lg border border-accent bg-surface-2 shadow-2xl"
                style={{ aspectRatio: CARD_ASPECT[cardOrientation] }}
              >
                {dragScene.thumbnailUrl ? (
                  <img
                    src={dragScene.thumbnailUrl}
                    className="h-full w-full object-cover"
                    draggable={false}
                    alt=""
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-paper text-faint">
                    <ImageOff size={26} strokeWidth={1.3} />
                  </div>
                )}
                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-2 pb-1.5 pt-6">
                  <div className="truncate text-[13px] font-semibold text-white drop-shadow">
                    {dragScene.name}
                  </div>
                </div>
              </div>
            )}
          </DragOverlay>
        </DndContext>
        {scenes.length === 0 && (
          <p className="mt-6 text-center text-[13px] text-faint">
            {t('ui.addASceneToSaveItsPromptAndResolutionQueueItWithThenGenerateWithf7ce9b6')}
          </p>
        )}
      </div>
      {/* [custom] 검수 모드 — 지금 보이는 순서(미생성만 보기면 그 목록)대로 대표 이미지를 넘겨 본다 */}
      {reviewSceneId != null && <SceneReview scenes={shownScenes} />}
    </div>
  )
}

/** 편집 모드 일괄 작업 바 */
function BulkBar(): React.JSX.Element {
  const selection = useScenesStore((s) => s.selection)
  const presets = useScenesStore((s) => s.presets)
  const activePresetId = useScenesStore((s) => s.activePresetId)
  const selectAll = useScenesStore((s) => s.selectAll)
  const clearSelection = useScenesStore((s) => s.clearSelection)
  const bulkMove = useScenesStore((s) => s.bulkMove)
  const bulkDelete = useScenesStore((s) => s.bulkDelete)
  const bulkSetResolution = useScenesStore((s) => s.bulkSetResolution)
  const bulkAdjustReserve = useScenesStore((s) => s.bulkAdjustReserve)
  const casts = useScenesStore((s) => s.casts)
  const activeCastId = useScenesStore((s) => s.activeCastId)
  const batchCount = useGenerationStore((s) => s.batchCount)
  const customResolutions = useResolutionsStore((s) => s.custom)
  const bulkClearFavorites = useScenesStore((s) => s.bulkClearFavorites)
  const bulkClearImages = useScenesStore((s) => s.bulkClearImages)
  const bulkExportZip = useScenesStore((s) => s.bulkExportZip)
  const t = useT()

  const n = selection.size
  const disabled = n === 0
  const activeCast = casts.find((c) => c.id === activeCastId) ?? null

  function reserveTip(delta: number): string {
    const step = Math.abs(delta) * (batchCount || 1)
    const who = activeCast
      ? t('ui.namedCast', activeCast.name || t('ui.unnamed'))
      : t('ui.sidebarSettings')
    return t('ui.adjustQueueForSelectedScenes', n, who, delta > 0 ? '+' : '-', step)
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-surface-2 px-3 py-2 text-[13px]">
      <span className="font-medium text-ink">{t('ui.valueSelected', n)}</span>
      <Button size="sm" variant="ghost" onClick={selectAll}>
        {t('ui.selectAll')}
      </Button>
      <Button size="sm" variant="ghost" onClick={clearSelection} disabled={disabled}>
        {t('ui.clear')}
      </Button>
      <div className="mx-1 h-4 w-px bg-line" />

      {/* 선택 씬만 예약 증감 — 단위·대상 출연은 카드의 +/-와 동일 */}
      <div className="flex items-center gap-0.5 rounded-full border border-line bg-paper p-0.5">
        <span className="px-1.5 text-[12px] text-muted">{t('ui.queue')}</span>
        <button
          className="grid size-5 place-items-center rounded-full text-ink hover:bg-surface-2 disabled:opacity-30"
          disabled={disabled}
          title={reserveTip(-1)}
          aria-label={reserveTip(-1)}
          onClick={() => void bulkAdjustReserve(-1)}
        >
          <Minus size={13} />
        </button>
        <button
          className="grid size-5 place-items-center rounded-full text-ink hover:bg-surface-2 disabled:opacity-30"
          disabled={disabled}
          title={reserveTip(1)}
          aria-label={reserveTip(1)}
          onClick={() => void bulkAdjustReserve(1)}
        >
          <Plus size={13} />
        </button>
      </div>
      <div className="mx-1 h-4 w-px bg-line" />

      {/* 프리셋 이동 */}
      <Popover>
        <PopoverTrigger asChild>
          <Button size="sm" variant="ghost" disabled={disabled}>
            {t('ui.moveToPreset')}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-44 p-1">
          {presets
            .filter((p) => p.id !== activePresetId)
            .map((p) => (
              <MenuItem key={p.id} label={p.name} onClick={() => void bulkMove(p.id)} />
            ))}
          {presets.filter((p) => p.id !== activePresetId).length === 0 && (
            <p className="px-2 py-1.5 text-[12px] text-faint">{t('ui.noOtherPresets')}</p>
          )}
        </PopoverContent>
      </Popover>

      {/* 해상도 일괄 (기본 + 커스텀) */}
      <Select
        onValueChange={(v) => {
          const [w, h] = v.split('x').map(Number)
          if (w && h) void bulkSetResolution(w, h)
        }}
      >
        <SelectTrigger className="h-8 w-40" disabled={disabled}>
          <SelectValue placeholder={t('ui.changeResolution')} />
        </SelectTrigger>
        <SelectContent>
          {RESOLUTIONS.map((r) => (
            <SelectItem key={r.label} value={`${r.width}x${r.height}`}>
              {t(r.label)}
            </SelectItem>
          ))}
          {customResolutions.map((r) => (
            <SelectItem key={r.label} value={`${r.width}x${r.height}`}>
              {r.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void bulkExportZip()}>
        <FolderArchive size={13} /> ZIP
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={() => void bulkClearFavorites()}
      >
        {t('ui.removeFavorites')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={async () => {
          if (
            await askConfirm(t('ui.clearImages'), {
              message: t(
                'ui.deletesAllGeneratedImagesOfTheValueSelectedScenesThisCannotBeUndone',
                n
              ),
              confirmLabel: t('ui.clear.719ea39'),
              danger: true
            })
          )
            void bulkClearImages()
        }}
      >
        {t('ui.clearImages')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="text-danger-ink"
        disabled={disabled}
        onClick={async () => {
          if (
            await askConfirm(t('ui.deleteScene'), {
              message: t('ui.deletesTheValueSelectedScenes', n),
              confirmLabel: t('ui.delete'),
              danger: true
            })
          )
            void bulkDelete()
        }}
      >
        <Trash2 size={13} /> {t('ui.delete')}
      </Button>
    </div>
  )
}

// 카드 비율은 해상도와 무관하게 고정 (혼합 해상도에서도 레이아웃 균일)
const CARD_ASPECT = { portrait: '832 / 1216', landscape: '1216 / 832', square: '1 / 1' } as const

function dndStyle(sortable: ReturnType<typeof useSortable>): CSSProperties {
  const t = sortable.transform
  return {
    // 드래그되는 원본은 숨긴다 — 실제 이동은 DragOverlay 클론이 담당 (프레임 저하 방지)
    transform: t ? `translate3d(${Math.round(t.x)}px, ${Math.round(t.y)}px, 0)` : undefined,
    transition: sortable.transition,
    opacity: sortable.isDragging ? 0 : undefined
  }
}

/**
 * 예약 배지 목록 — 사이드바('') 예약은 빨강(color: null → bg-danger), 출연 예약은 출연 고유색.
 * 삭제된 출연의 잔여 예약은 회색으로 표시해 정리할 수 있게 한다.
 */
function reserveBadgeLabel(
  b: { key: string; name: string; deleted?: boolean },
  t: ReturnType<typeof useT>
): string {
  if (b.key === '') return t('ui.sidebarSettings')
  if (b.deleted) return t('ui.deletedCast')
  return b.name || t('ui.unnamed')
}

function reserveBadges(
  scene: Scene,
  casts: SceneCast[]
): { key: string; name: string; count: number; color: string | null; deleted?: boolean }[] {
  const out: {
    key: string
    name: string
    count: number
    color: string | null
    deleted?: boolean
  }[] = []
  const sidebar = scene.reserves[''] ?? 0
  if (sidebar > 0) out.push({ key: '', name: '', count: sidebar, color: null })
  for (const c of casts) {
    const n = scene.reserves[c.id] ?? 0
    if (n > 0) out.push({ key: c.id, name: c.name, count: n, color: c.color })
  }
  for (const [id, n] of Object.entries(scene.reserves)) {
    if (id !== '' && n > 0 && !casts.some((c) => c.id === id))
      out.push({ key: id, name: '', count: n, color: null, deleted: true })
  }
  return out
}

// dnd-kit useSortable은 렌더 중 ref/listener props를 JSX에 전달하는 것이 공식 사용 패턴이다.
/* eslint-disable react-hooks/refs */
const SceneCard = memo(function SceneCard({
  scene,
  generating
}: {
  scene: Scene
  generating: boolean
}): React.JSX.Element {
  const live = useSceneFrame(scene.id, generating) // [custom] 동시 생성이면 이 씬을 뽑는 계정 것
  const editMode = useScenesStore((s) => s.editMode)
  const cardOrientation = useScenesStore((s) => s.cardOrientation)
  const selection = useScenesStore((s) => s.selection)
  const toggleSelected = useScenesStore((s) => s.toggleSelected)
  const rangeSelect = useScenesStore((s) => s.rangeSelect)
  const select = useScenesStore((s) => s.select)
  const update = useScenesStore((s) => s.update)
  const duplicate = useScenesStore((s) => s.duplicate)
  const remove = useScenesStore((s) => s.remove)
  const adjustReserve = useScenesStore((s) => s.adjustReserve)
  const setReserve = useScenesStore((s) => s.setReserve)
  const casts = useScenesStore((s) => s.casts)
  const activeCastId = useScenesStore((s) => s.activeCastId)
  const sortable = useSortable({ id: `scene-${scene.id}` })
  const t = useT()
  // [custom] 히스토리 '씬 위치로 이동'으로 찾아온 카드 강조 / 검수 모드
  const focused = useScenesStore((s) => s.focusSceneId === scene.id)
  const setReviewScene = useScenesStore((s) => s.setReviewScene)

  // +/- 는 현재 선택된 출연의 예약을 조작하므로 그 출연의 수만 표시 (배지가 전체 내역 담당)
  const activeCast = casts.find((c) => c.id === activeCastId) ?? null
  const ctxCount = scene.reserves[activeCastId] ?? 0

  const checked = selection.has(scene.id)
  // 이미지 우선순위: 생성 중 스트리밍 > 저장 썸네일(가벼움, 드래그 렉 방지) > 원본 > 없음.
  // 카드는 작게 표시되므로 640 webp 썸네일이면 충분히 선명하고, 풀해상도 대신 써서 드래그가 부드럽다.
  const src = live
    ? `data:image/png;base64,${live}`
    : scene.thumbnailUrl || (scene.thumbnailPath ? imageUrl(scene.thumbnailPath) : null)

  // 우클릭 메뉴/3-dot 공용 액션
  const renameScene = async (): Promise<void> => {
    const name = await askText(t('ui.sceneName'), scene.name)
    if (name) void update(scene.id, { name })
  }
  // [custom] 씬 메모(별명)
  const setMemo = useScenesStore((s) => s.setMemo)
  const setTransparent = useScenesStore((s) => s.setTransparent)
  const setReferencesOff = useScenesStore((s) => s.setReferencesOff)
  const editMemo = async (): Promise<void> => {
    const memo = await askText(
      t('ui.customSceneMemoTitleValue', scene.name),
      scene.memo ?? '',
      t('ui.customSceneMemoPlaceholder')
    )
    if (memo !== null) void setMemo(scene.id, memo)
  }
  const openFolder = async (): Promise<void> => {
    const { ok } = await window.nais.invoke('scenes:openFolder', { sceneId: scene.id })
    if (!ok) toast(t('ui.noGeneratedImageFolderYet'), 'info')
  }
  // [custom] '미생성' 표시를 수동으로 끈다
  const clearPending = async (): Promise<void> => {
    await window.nais.invoke('scenes:clearPending', { id: scene.id })
    useScenesStore.setState((st) => ({
      scenes: st.scenes.map((s) => (s.id === scene.id ? { ...s, pending: false } : s))
    }))
  }
  const removeScene = async (): Promise<void> => {
    if (
      await askConfirm(t('ui.deleteScene'), {
        message: t('ui.deletesTheSceneValue', scene.name),
        confirmLabel: t('ui.delete'),
        danger: true
      })
    )
      void remove(scene.id)
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={sortable.setNodeRef}
          {...sortable.attributes}
          {...sortable.listeners}
          data-scene-id={scene.id}
          className={cn(
            'group relative touch-none overflow-hidden rounded-lg border bg-surface-2 transition',
            editMode && checked ? 'border-accent ring-2 ring-accent/40' : 'border-line',
            focused && 'border-accent ring-4 ring-accent',
            sortable.isDragging && 'shadow-xl'
          )}
          style={{ aspectRatio: CARD_ASPECT[cardOrientation], ...dndStyle(sortable) }}
          onClick={(e) => {
            if (editMode) {
              if (e.shiftKey) rangeSelect(scene.id)
              else toggleSelected(scene.id)
              return
            }
            noteSceneCardClick(scene, e) // [custom] 곧바로 한 번 더 누르면 검수 모드
            select(scene.id)
          }}
        >
          {/* 배경 이미지 (생성 중이면 스트리밍 프리뷰) */}
          {src ? (
            <img
              src={src}
              className="h-full w-full cursor-pointer object-cover"
              draggable={false}
              {...thumbnailFallback(scene.thumbnailPath)}
              alt=""
            />
          ) : (
            <div className="flex h-full w-full cursor-pointer items-center justify-center bg-paper text-faint">
              <ImageOff size={26} strokeWidth={1.3} />
            </div>
          )}

          {/* 생성 준비 중(프리뷰 뜨기 전) 스피너 */}
          {generating && !live && (
            <div className="absolute inset-0 grid place-items-center bg-black/40">
              <Loader2 size={28} className="animate-spin text-white" strokeWidth={2} />
            </div>
          )}

          {/* 예약 배지 — 좌측 상단 세로 스택: 사이드바 예약(빨강) + 출연별 고유색.
              출연이 많으면 카드 아래로 뚫고 나가므로 4개까지만 보이고 나머지는 +n 요약 */}
          {scene.reserveCount > 0 &&
            (() => {
              const badges = reserveBadges(scene, casts)
              const shown = badges.slice(0, 4)
              const rest = badges.slice(4)
              return (
                <div className="absolute left-1.5 top-1.5 flex flex-col items-start gap-1">
                  {shown.map((b) => (
                    <span
                      key={b.key}
                      className={cn(
                        'grid h-6 min-w-6 place-items-center rounded-full px-1.5 text-[12px] font-bold shadow',
                        b.deleted
                          ? 'bg-black/60 text-white/80'
                          : b.color === null
                            ? 'bg-danger text-on-danger'
                            : 'text-white'
                      )}
                      style={b.color ? { backgroundColor: b.color } : undefined}
                      title={t('ui.valueValueImages', reserveBadgeLabel(b, t), b.count)}
                    >
                      {b.count}
                    </span>
                  ))}
                  {rest.length > 0 && (
                    <span
                      className="grid h-6 min-w-6 place-items-center rounded-full bg-black/60 px-1.5 text-[11px] font-bold text-white shadow"
                      title={rest
                        .map((b) => t('ui.valueValueImages', reserveBadgeLabel(b, t), b.count))
                        .join('\n')}
                    >
                      +{rest.length}
                    </span>
                  )}
                </div>
              )
            })()}

          {/* [custom] 변경 후 미생성 표시 — 3점 메뉴 왼쪽 */}
          {scene.pending && (
            <span className="pointer-events-none absolute right-9 top-1.5 rounded-full bg-accent px-1.5 py-0.5 text-[11px] font-bold leading-none text-on-accent shadow">
              {t('ui.notGenerated')}
            </span>
          )}
          {/* [custom] 대표 이미지가 확인 전 자동칠(딸깍) */}
          {scene.autoCensor && (
            <span
              className={cn(
                'pointer-events-none absolute right-9 rounded-full bg-hue-amber px-1.5 py-0.5 text-[11px] font-bold leading-none text-black shadow',
                scene.pending ? 'top-7' : 'top-1.5'
              )}
            >
              {t('ui.customAutoCensorBadge')}
            </span>
          )}

          {/* 우측 상단 — 편집 모드 체크박스 / 일반 3점 메뉴 */}
          {editMode ? (
            <span
              className={cn(
                'absolute right-1.5 top-1.5 grid size-5 place-items-center rounded border-2 transition',
                checked ? 'border-accent bg-accent text-on-accent' : 'border-white/80 bg-black/30'
              )}
            >
              {checked && <span className="text-[11px] leading-none">✓</span>}
            </span>
          ) : (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-full bg-black/55 text-white opacity-0 transition hover:bg-black/70 group-hover:opacity-100"
                  aria-label={t('ui.namedMenu', scene.name)}
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <MoreVertical size={14} />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-40 p-1" onClick={(e) => e.stopPropagation()}>
                <MenuItem
                  icon={<Pencil size={13} />}
                  label={t('ui.rename')}
                  onClick={() => void renameScene()}
                />
                <MenuItem
                  icon={<StickyNote size={13} />}
                  label={t('ui.customSceneMemoEdit')}
                  onClick={() => void editMemo()}
                />
                <MenuItem
                  icon={<Grid2x2 size={13} />}
                  label={t(
                    scene.transparent
                      ? 'ui.customSceneTransparentOff'
                      : 'ui.customSceneTransparentOn'
                  )}
                  onClick={() => void setTransparent(scene.id, !scene.transparent)}
                />
                <MenuItem
                  icon={<ImageOff size={13} />}
                  label={t(
                    scene.referencesOff
                      ? 'ui.customSceneReferencesOn'
                      : 'ui.customSceneReferencesOff'
                  )}
                  onClick={() => void setReferencesOff(scene.id, !scene.referencesOff)}
                />
                <MenuItem
                  icon={<Copy size={13} />}
                  label={t('ui.duplicate')}
                  onClick={() => void duplicate(scene.id)}
                />
                <MenuItem
                  icon={<FolderOpen size={13} />}
                  label={t('ui.openFolder')}
                  onClick={() => void openFolder()}
                />
                <MenuItem
                  icon={<Trash2 size={13} />}
                  label={t('ui.delete')}
                  danger
                  onClick={() => void removeScene()}
                />
              </PopoverContent>
            </Popover>
          )}

          {/* 하단 그라디언트 + 이름 + 예약 +/- */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/40 to-transparent px-2 pb-1.5 pt-6">
            <div className="pointer-events-auto flex items-end justify-between gap-1">
              <div className="min-w-0">
                {editMode ? (
                  <input
                    className="w-full truncate rounded bg-white/15 px-1 py-0.5 text-[13px] font-medium text-white outline-none placeholder:text-white/50 focus:bg-white/25"
                    value={scene.name}
                    aria-label={t('ui.sceneName')}
                    onClick={(e) => e.stopPropagation()}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => void update(scene.id, { name: e.target.value })}
                  />
                ) : (
                  <div className="truncate text-[13px] font-semibold text-white drop-shadow">
                    {scene.name}
                  </div>
                )}
                {/* [custom] 씬별 투명 배경 표시 */}
                {scene.transparent && (
                  <div
                    className="mt-0.5 flex w-fit items-center gap-1 rounded bg-white/90 px-1 text-[10.5px] font-medium leading-4 text-black"
                    title={t('ui.customSceneTransparentHint')}
                  >
                    <Grid2x2 size={10} /> {t('ui.transparentBackground')}
                  </div>
                )}
                {/* [custom] 레퍼런스를 끈 씬 표시 */}
                {scene.referencesOff && (
                  <div
                    className="mt-0.5 flex w-fit items-center gap-1 rounded bg-black/70 px-1 text-[10.5px] font-medium leading-4 text-white"
                    title={t('ui.customSceneReferencesOffHint')}
                  >
                    <ImageOff size={10} /> {t('ui.customSceneReferencesOffBadge')}
                  </div>
                )}
                {/* [custom] 씬별 i2i 표시 */}
                {scene.img2img && (
                  <div
                    className="mt-0.5 flex w-fit items-center gap-1 rounded bg-sky-600/90 px-1 text-[10.5px] font-medium leading-4 text-white"
                    title={t(
                      'ui.customSceneI2iHintValue',
                      scene.img2img.source,
                      String(scene.img2img.strength),
                      String(scene.img2img.noise)
                    )}
                  >
                    <ImagePlus size={10} /> {t('ui.customSceneI2iBadge')}
                    {scene.img2img.mask && ` · ${t('ui.customSceneInpaintBadge')}`}
                  </div>
                )}
                {/* [custom] 씬별 인물 수 */}
                {scene.characters && scene.characters.length > 0 && (
                  <div
                    className="mt-0.5 flex w-fit items-center gap-1 rounded bg-violet-600/90 px-1 text-[10.5px] font-medium leading-4 text-white"
                    title={scene.characters.map((c) => c.prompt).join('\n')}
                  >
                    <UsersRound size={10} />{' '}
                    {t('ui.customSceneCharactersBadgeValue', scene.characters.length)}
                    {scene.characters.some((c) => c.reference) &&
                      ` · ${t('ui.customSceneCharRefBadge')}`}
                  </div>
                )}
                {/* [custom] 씬 메모 — 어떤 장면인지 한눈에 */}
                {scene.memo && (
                  <div
                    className="truncate text-[11.5px] leading-tight text-white/85 drop-shadow"
                    title={scene.memo}
                  >
                    {scene.memo}
                  </div>
                )}
              </div>
              {/* 예약 +/- */}
              <div
                className="flex shrink-0 items-center gap-0.5 rounded-full bg-black/55 p-0.5"
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
              >
                <button
                  className="grid size-5 place-items-center rounded-full text-white hover:bg-white/20 disabled:opacity-30"
                  disabled={ctxCount === 0}
                  aria-label={t('ui.decreaseSceneQueue', scene.name)}
                  onClick={() => void adjustReserve(scene.id, -1)}
                >
                  <Minus size={13} />
                </button>
                <ReserveCount
                  value={ctxCount}
                  className={cn(
                    'min-w-5 rounded-full px-1 text-center text-[12px] font-medium text-white',
                    !activeCast && ctxCount > 0 && 'bg-danger text-on-danger'
                  )}
                  style={
                    activeCast && ctxCount > 0 ? { backgroundColor: activeCast.color } : undefined
                  }
                  title={
                    activeCast
                      ? t('ui.queuedForCastValue', activeCast.name)
                      : t('ui.queuedWithSidebarSettings')
                  }
                  onCommit={(n) => void setReserve(scene.id, n)}
                />
                <button
                  className="grid size-5 place-items-center rounded-full text-white hover:bg-white/20"
                  aria-label={t('ui.increaseSceneQueue', scene.name)}
                  onClick={() => void adjustReserve(scene.id, 1)}
                >
                  <Plus size={13} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => void renameScene()}>
          <Pencil size={13} /> {t('ui.rename')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void editMemo()}>
          <StickyNote size={13} /> {t('ui.customSceneMemoEdit')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void setTransparent(scene.id, !scene.transparent)}>
          <Grid2x2 size={13} />{' '}
          {t(scene.transparent ? 'ui.customSceneTransparentOff' : 'ui.customSceneTransparentOn')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void setReferencesOff(scene.id, !scene.referencesOff)}>
          <ImageOff size={13} />{' '}
          {t(scene.referencesOff ? 'ui.customSceneReferencesOn' : 'ui.customSceneReferencesOff')}
        </ContextMenuItem>
        {scene.memo && (
          <ContextMenuItem onSelect={() => void setMemo(scene.id, '')}>
            <StickyNote size={13} className="opacity-50" /> {t('ui.customSceneMemoClear')}
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => void duplicate(scene.id)}>
          <Copy size={13} /> {t('ui.duplicate')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void openFolder()}>
          <FolderOpen size={13} className="text-hue-amber" /> {t('ui.openFolder')}
        </ContextMenuItem>
        {scene.pending && (
          <ContextMenuItem onSelect={() => void clearPending()}>
            <CircleDashed size={13} /> {t('ui.markAsChecked')}
          </ContextMenuItem>
        )}
        {/* [custom] 대표 이미지(카드에 보이는 그림) 저장 / 검수 모드 */}
        {scene.thumbnailPath && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() =>
                void window.nais.invoke('images:saveAs', {
                  filePath: scene.thumbnailPath,
                  defaultName: scene.name
                })
              }
            >
              <Download size={13} /> {t('ui.customSaveTopImage')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => setReviewScene(scene.id)}>
              <ScanEye size={13} className="text-hue-sky" /> {t('ui.customReviewFromHere')}
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem danger onSelect={() => void removeScene()}>
          <Trash2 size={13} /> {t('ui.delete')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})
/* eslint-enable react-hooks/refs */

function MenuItem({
  icon,
  label,
  onClick,
  danger
}: {
  icon?: React.ReactNode
  label: string
  onClick: () => void
  danger?: boolean
}): React.JSX.Element {
  return (
    <button
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-surface-2',
        danger && 'text-danger-ink'
      )}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  )
}
