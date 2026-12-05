import { Eye, FileCog, Loader2, Square, Tags, WandSparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AutoCensorProgress, AutoCensorSummary } from '@shared/types'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { useScenesStore } from '../stores/scenes-store'
import { askConfirm, askText } from '../stores/dialog-store'
import { toast } from '../stores/toast-store'
import { Button } from './ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from './ui/context-menu'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path

/**
 * [custom] 전체 딸깍 — 이 프리셋의 씬마다 대표 이미지를 학습한 감지 모델로 본다.
 * 긍정 프롬프트에 대상 태그(기본 censored)가 있으면 칠해서 '자동칠 · 확인 전'으로 저장하고,
 * 태그가 없으면 칠하지 않고 의심만 알린다. 이미 칠한 그림은 건너뛴다.
 * 우클릭(길게 누르기) = 모델 파일·대상 태그 바꾸기, 돌고 있으면 멈추기.
 * 옆의 '확인 전 N' = 확인 전 자동칠 씬만 보기 (검수 모드도 그 씬들만 넘긴다).
 */
export function AutoCensorButton({ presetId }: { presetId: number | null }): React.JSX.Element {
  const t = useT()
  const [progress, setProgress] = useState<AutoCensorProgress | null>(null)
  const [config, setConfig] = useState<{ model: string; tags: string } | null>(null)
  // 끝난 뒤 이름을 봐야 하는 것 (의심·찾은 곳 없음·실패) — 확인 버튼 하나짜리 창
  const [result, setResult] = useState<string | null>(null)
  // 확인 전 자동칠 씬 수 — 있으면 '그것만 보기' 버튼이 나온다
  const autoCount = useScenesStore((s) => s.scenes.filter((x) => x.autoCensor).length)
  const autoOnly = useScenesStore((s) => s.autoOnly)
  const setAutoOnly = useScenesStore((s) => s.setAutoOnly)

  // 진행 — 요청 파일로 돌릴 때도 온다
  useEffect(
    () =>
      window.nais.on('custom:censorAutoProgress', (next) =>
        setProgress(next.finished ? null : next)
      ),
    []
  )

  const pickModel = async (): Promise<boolean> => {
    try {
      const picked = await window.nais.invoke('custom:censorAutoPickModel', undefined)
      if (picked.canceled) return false
      toast(t('ui.customCensorAutoModelSetValue', fileName(picked.path)), 'success')
      return true
    } catch (e) {
      toast(message(e), 'error')
      return false
    }
  }

  const report = (summary: AutoCensorSummary): void => {
    toast(
      t(
        summary.canceled ? 'ui.customAutoCensorCanceledValue' : 'ui.customAutoCensorDoneValue',
        summary.painted.length,
        summary.already,
        summary.none.length,
        summary.suspects.length,
        summary.failed.length
      ),
      summary.failed.length > 0 ? 'error' : 'success'
    )
    // 이름을 봐야 하는 것 (의심·찾은 곳 없음·실패)은 창으로 보여 준다
    const lines: string[] = []
    if (summary.suspects.length > 0)
      lines.push(
        t(
          'ui.customAutoCensorSuspectsValue',
          summary.suspects.map((s) => `${s.scene} (${s.part} ${s.conf})`).join(', ')
        )
      )
    if (summary.none.length > 0)
      lines.push(t('ui.customAutoCensorNoneValue', summary.none.join(', ')))
    if (summary.failed.length > 0)
      lines.push(
        t(
          'ui.customAutoCensorFailedValue',
          summary.failed.map((f) => `${f.scene}: ${f.reason}`).join(' / ')
        )
      )
    if (lines.length > 0) setResult(lines.join('\n\n'))
  }

  const run = async (): Promise<void> => {
    if (presetId == null) return
    if (progress) {
      // 돌고 있으면 누르기 = 멈추기
      if (
        await askConfirm(t('ui.customAutoCensorStop'), {
          confirmLabel: t('ui.customAutoCensorStop')
        })
      )
        await window.nais.invoke('custom:censorAutoCancel', undefined)
      return
    }
    try {
      let plan = await window.nais.invoke('custom:censorAutoPlan', { presetId })
      if (plan.tagged + plan.untagged === 0) {
        toast(t('ui.customAutoCensorNothing'), 'info')
        return
      }
      if (!plan.model) {
        if (!(await pickModel())) return
        plan = await window.nais.invoke('custom:censorAutoPlan', { presetId })
      }
      const ok = await askConfirm(t('ui.customAutoCensorConfirmTitleValue', plan.preset), {
        message: t(
          'ui.customAutoCensorConfirmMessageValue',
          plan.tagged,
          plan.untagged,
          plan.already,
          plan.tags
        ),
        confirmLabel: t('ui.customAutoCensorRun')
      })
      if (!ok) return
      setProgress({ presetId, preset: plan.preset, done: 0, total: plan.total, scene: '' })
      report(await window.nais.invoke('custom:censorAutoRun', { presetId }))
    } catch (e) {
      toast(message(e), 'error')
    } finally {
      setProgress(null)
    }
  }

  const changeTags = async (): Promise<void> => {
    const next = await askText(t('ui.customAutoCensorTagsPrompt'), config?.tags ?? '')
    if (next === null) return
    const { tags } = await window.nais.invoke('custom:censorAutoSetTags', { tags: next })
    toast(t('ui.customAutoCensorTagsValue', tags), 'success')
  }

  const tip = progress
    ? t('ui.customAutoCensorProgressValue', progress.done, progress.total)
    : t('ui.customAutoCensorTip')

  return (
    <>
      <ContextMenu
        onOpenChange={(open) => {
          if (open)
            void window.nais
              .invoke('custom:censorAutoConfig', undefined)
              .then(({ model, tags }) => setConfig({ model, tags }))
        }}
      >
        <Tooltip>
          <ContextMenuTrigger asChild>
            <TooltipTrigger asChild>
              <button
                onClick={() => void run()}
                disabled={presetId == null}
                aria-label={tip}
                aria-busy={progress != null}
                className="flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-35"
              >
                {progress ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    <span className="font-mono text-[11px] tabular-nums">
                      {progress.done}/{progress.total}
                    </span>
                  </>
                ) : (
                  <WandSparkles size={16} />
                )}
              </button>
            </TooltipTrigger>
          </ContextMenuTrigger>
          <TooltipContent>{tip}</TooltipContent>
        </Tooltip>
        <ContextMenuContent className="max-w-80">
          <div className="truncate px-2 py-1 text-[11.5px] text-faint" title={config?.model ?? ''}>
            {config === null
              ? '…'
              : config.model
                ? t('ui.customAutoCensorModelValue', fileName(config.model))
                : t('ui.customAutoCensorNoModelSet')}
          </div>
          <div className="truncate px-2 pb-1 text-[11.5px] text-faint">
            {config ? t('ui.customAutoCensorTagsValue', config.tags) : '…'}
          </div>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void run()} disabled={progress != null}>
            <WandSparkles size={13} /> {t('ui.customAutoCensorRun')}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void pickModel()}>
            <FileCog size={13} /> {t('ui.customAutoCensorChangeModel')}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void changeTags()}>
            <Tags size={13} /> {t('ui.customAutoCensorChangeTags')}
          </ContextMenuItem>
          {progress && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                onSelect={() => void window.nais.invoke('custom:censorAutoCancel', undefined)}
              >
                <Square size={13} /> {t('ui.customAutoCensorStop')}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
        <Dialog open={result !== null} onOpenChange={(open) => !open && setResult(null)}>
          <DialogContent className="max-w-[440px] p-5">
            <DialogTitle className="mb-2">{t('ui.customAutoCensorResultTitle')}</DialogTitle>
            <p className="max-h-[50vh] overflow-y-auto whitespace-pre-line break-words text-[13px] leading-relaxed text-muted">
              {result}
            </p>
            <div className="mt-5 flex justify-end">
              <Button variant="accent" autoFocus onClick={() => setResult(null)}>
                {t('ui.ok')}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </ContextMenu>
      {(autoCount > 0 || autoOnly) && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={() => setAutoOnly(!autoOnly)}
              aria-pressed={autoOnly}
              aria-label={t('ui.customAutoCensorShowOnlyValue', autoCount)}
              className={cn(
                'flex h-8 items-center gap-1 rounded-md px-1.5 text-[12px] font-semibold transition-colors',
                autoOnly ? 'bg-hue-amber text-black' : 'text-hue-amber hover:bg-surface-2'
              )}
            >
              <Eye size={14} />
              {t('ui.customAutoCensorPendingCountValue', autoCount)}
            </button>
          </TooltipTrigger>
          <TooltipContent>{t('ui.customAutoCensorShowOnlyValue', autoCount)}</TooltipContent>
        </Tooltip>
      )}
    </>
  )
}
