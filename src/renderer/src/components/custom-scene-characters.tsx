import { Move, Plus, UsersRound, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { CharacterCard, Scene, SceneCharacter } from '@shared/types'
import { DEFAULT_POSITION_GUIDES } from '../lib/character-position'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { useScenesStore } from '../stores/scenes-store'
import { CharacterPositionCanvas } from './character-position-editor'
import { PromptEditor } from './prompt-editor'

/** NAI 캐릭터 프롬프트 한도 */
const MAX = 6
/** 글자를 칠 때마다 저장하지 않고 잠깐 멈추면 저장한다 */
const SAVE_MS = 400

const hasPosition = (c: SceneCharacter): boolean => c.x !== undefined && c.y !== undefined

/** 위치를 켤 때 위치가 없는 인물을 가로로 고르게 놓는다 */
function spread(chars: SceneCharacter[]): SceneCharacter[] {
  return chars.map((c, i) =>
    hasPosition(c)
      ? c
      : { ...c, x: Math.round(((i + 1) / (chars.length + 1)) * 1000) / 1000, y: 0.5 }
  )
}

const withoutPosition = (c: SceneCharacter): SceneCharacter => ({
  prompt: c.prompt,
  negativePrompt: c.negativePrompt,
  ...(c.reference ? { reference: c.reference } : {})
})

/**
 * [custom] 씬별 인물 — 씬마다 캐릭터 프롬프트를 넣고 위치를 잡는다.
 * 넣어 둔 씬은 사이드바 캐릭터 대신 이 인물들로 뽑는다 (씬 JSON의 `characters` 칸과 같은 값).
 */
export function SceneCharacters({ scene }: { scene: Scene }): React.JSX.Element {
  const t = useT()
  const setCharacters = useScenesStore((s) => s.setCharacters)
  const [chars, setChars] = useState<SceneCharacter[]>(scene.characters ?? [])
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pending = useRef<SceneCharacter[] | null>(null)
  // 마지막으로 저장한 값 — 저장이 돌아와 다시 읽힐 때 아직 비어 있는 새 인물 칸이 사라지지 않게
  const lastSaved = useRef<string | null>(null)

  // 다른 씬으로 바꾸거나 감시 폴더가 바꾸면 다시 읽는다 (치는 중인 글은 저장한 뒤에)
  const sceneKey = `${scene.id}:${JSON.stringify(scene.characters ?? [])}`
  useEffect(() => {
    if (pending.current) return
    if (lastSaved.current === JSON.stringify(scene.characters ?? [])) return
    lastSaved.current = null
    setChars(scene.characters ?? [])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneKey])

  // 씬을 떠날 때 못 한 저장을 마친다
  useEffect(() => {
    const id = scene.id
    return () => {
      clearTimeout(timer.current)
      if (pending.current)
        void setCharacters(
          id,
          pending.current.filter((c) => c.prompt.trim())
        )
      pending.current = null
      lastSaved.current = null
    }
  }, [scene.id, setCharacters])

  const save = (next: SceneCharacter[], now = false): void => {
    setChars(next)
    pending.current = next
    clearTimeout(timer.current)
    const run = (): void => {
      pending.current = null
      // 빈 인물은 저장하지 않는다 (보낼 수 없다)
      const kept = next.filter((c) => c.prompt.trim())
      lastSaved.current = JSON.stringify(kept)
      void setCharacters(scene.id, kept)
    }
    if (now) run()
    else timer.current = setTimeout(run, SAVE_MS)
  }

  const positions = chars.length > 0 && chars.some(hasPosition)
  const patch = (index: number, change: Partial<SceneCharacter>, now = false): void =>
    save(
      chars.map((c, i) => (i === index ? { ...c, ...change } : c)),
      now
    )

  const cards: CharacterCard[] = chars.map((c, i) => ({
    id: i,
    name: t('ui.customSceneCharacterNameValue', i + 1),
    prompt: c.prompt,
    negativePrompt: c.negativePrompt,
    thumbnail: '',
    enabled: true,
    center: { x: c.x ?? 0.5, y: c.y ?? 0.5 },
    folderId: null
  }))

  return (
    <section className="mt-2 grid gap-2 rounded-lg border border-line p-2">
      <div className="flex items-center gap-2 text-[12px]">
        <UsersRound size={13} className="text-muted" />
        <span className="font-medium text-ink">{t('ui.customSceneCharacters')}</span>
        {chars.length > 0 && <span className="text-muted">{chars.length}</span>}
        <div className="flex-1" />
        {chars.length > 0 && (
          <button
            type="button"
            aria-pressed={positions}
            title={t('ui.customSceneCharactersPositionsHint')}
            className={cn(
              'flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors',
              positions ? 'bg-accent text-on-accent' : 'bg-surface-2 text-muted hover:text-ink'
            )}
            onClick={() => save(positions ? chars.map(withoutPosition) : spread(chars), true)}
          >
            <Move size={12} /> {t('ui.customSceneCharactersPositions')}
          </button>
        )}
        <button
          type="button"
          disabled={chars.length >= MAX}
          className="flex h-6 items-center gap-1 rounded-md bg-surface-2 px-2 text-[11.5px] font-medium text-muted transition-colors hover:text-ink disabled:opacity-40"
          onClick={() => {
            const added: SceneCharacter = { prompt: '', negativePrompt: '' }
            const next = [...chars, added]
            // 위치를 쓰는 중이면 새 인물도 위치를 준다
            setChars(positions ? spread(next) : next)
          }}
        >
          <Plus size={12} /> {t('ui.customSceneCharacterAdd')}
        </button>
      </div>
      {chars.length > 0 && (
        <p className="text-[11px] leading-snug text-faint">{t('ui.customSceneCharactersHint')}</p>
      )}
      {chars.map((c, i) => (
        <div key={i} className="grid gap-1">
          <div className="flex items-center gap-1.5 text-[11.5px] text-muted">
            <span className="grid size-5 place-items-center rounded-full bg-surface-2 text-[10.5px] font-semibold text-ink">
              {i + 1}
            </span>
            <span>{t('ui.customSceneCharacterNameValue', i + 1)}</span>
            {/* [custom] 인물별 레퍼런스(시험) — 씬 JSON으로만 넣는다 */}
            {c.reference && (
              <span
                className="truncate rounded bg-sky-600/90 px-1 text-[10.5px] font-medium leading-4 text-white"
                title={c.reference.image}
              >
                {t('ui.customSceneCharRefBadge')} · {c.reference.image.split(/[\\/]/).pop()}
              </span>
            )}
            <div className="flex-1" />
            <button
              type="button"
              className="grid size-6 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-danger-ink"
              title={t('ui.customSceneCharacterRemoveValue', i + 1)}
              aria-label={t('ui.customSceneCharacterRemoveValue', i + 1)}
              onClick={() =>
                save(
                  chars.filter((_, j) => j !== i),
                  true
                )
              }
            >
              <X size={13} />
            </button>
          </div>
          <PromptEditor
            value={c.prompt}
            onValueChange={(v) => patch(i, { prompt: v })}
            placeholder={t('ui.customSceneCharacterNameValue', i + 1)}
            className="h-20 max-h-96 min-h-14 resize-y"
          />
          <PromptEditor
            value={c.negativePrompt}
            onValueChange={(v) => patch(i, { negativePrompt: v })}
            placeholder={t('ui.customSceneCharacterNegativeValue', i + 1)}
            negative
            className="h-12 max-h-64 min-h-10 resize-y"
          />
        </div>
      ))}
      {positions && (
        <div className="flex justify-center rounded-lg bg-surface-2 p-1.5">
          <CharacterPositionCanvas
            characters={cards}
            width={scene.width}
            height={scene.height}
            guides={DEFAULT_POSITION_GUIDES}
            maxHeight="260px"
            onPosition={(index, center) => patch(index, { x: center.x, y: center.y })}
          />
        </div>
      )}
    </section>
  )
}
