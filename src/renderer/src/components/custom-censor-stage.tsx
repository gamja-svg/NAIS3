import {
  Brush,
  Eraser,
  Hand,
  Loader2,
  Maximize,
  Expand,
  Minus,
  MousePointerClick,
  Pipette,
  Plus,
  Shrink,
  Undo2,
  WandSparkles,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AUTO_PAD_DEFAULT,
  AUTO_PAD_KEY,
  AUTO_PAD_MAX,
  AUTO_PAD_MIN,
  stepPad
} from '@shared/custom-censor-auto'
import type { CensorPickResult } from '@shared/types'
import { imageUrl } from '../lib/constants'
import {
  BRUSH_DEFAULT,
  BRUSH_MAX,
  BRUSH_MIN,
  TOLERANCE_DEFAULT,
  TOLERANCE_MAX,
  TOLERANCE_MIN,
  fitView,
  sampleColor,
  smartDab,
  stepBrush,
  stepTolerance,
  toImage,
  toolFor,
  zoomAt,
  type CensorTool,
  type CensorView,
  type Pixels
} from '../lib/custom-censor'
import { useT } from '../lib/i18n'
import { boolSetting, intSetting, useStoredSetting } from '../lib/stored-setting'
import { cn } from '../lib/utils'
import { useCensorStore } from '../stores/custom-censor-store'
import { toast } from '../stores/toast-store'

const BRUSH_SETTING = intSetting(BRUSH_MIN, BRUSH_MAX)
const TOLERANCE_SETTING = intSetting(TOLERANCE_MIN, TOLERANCE_MAX)
const PAD_SETTING = intSetting(AUTO_PAD_MIN, AUTO_PAD_MAX)
/** 마지막으로 고친 뒤 이만큼 손을 떼면 저장한다 */
const SAVE_DELAY_MS = 1200
const UNDO_MAX = 12

interface Session {
  /** 저장할 때 넘기는 그림 — 열 때의 대표 이미지, 한 번 저장한 뒤로는 칠한 그림 */
  opened: string
  basePath: string
  width: number
  height: number
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('image'))
    img.src = src
  })
}

/**
 * 칠 레이어를 PNG(base64)로 — 바로 끝나는 방식으로 뜬다. 나갈 때(화면에서 떼어진 뒤) 저장해야 해서,
 * 나중에 끝나는 toBlob은 떼어진 캔버스에서 끝내 불리지 않는 일이 있다.
 */
function canvasPngBase64(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL('image/png').split(',')[1] ?? ''
}

/**
 * [custom] 검수 모드의 검열 — 대표 이미지에 흰칠을 한다.
 * 휠 = 확대·축소, Ctrl+휠 = 붓 크기, 긋기 = 흰칠, Shift = 지우기, Alt+누르기 = 콕 찍기(누른 자리의 모양대로 칠함),
 * Space·가운데 버튼으로 끌기 = 이동, Ctrl+Z = 되돌리기. `색 맞춤`을 켜면 붓이 처음 닿은 자리와 비슷한 색만 칠한다(지운다). 키 없이 쓰는 화면용으로 아래에 같은 도구 버튼이 있다.
 * 원본 그림 위에 칠 레이어(흰색 + 알파)를 겹쳐 보여 주고, 손을 떼면 잠시 뒤 알아서 저장한다 —
 * 원본은 그대로 두고 칠한 그림이 씬의 새 대표 이미지가 된다 (main/custom/censor.ts).
 * `딸깍`(D) = 학습한 감지 모델이 찾은 자리를 한 번에 칠한다 (되돌리기 한 번). 전체 딸깍이 칠한 그림은
 * '자동칠 · 확인 전'으로 열리고, 고치거나 `확인`을 누르면 표시가 빠진다 (main/custom/censor-auto.ts).
 */
export function CensorStage({
  filePath
}: {
  /** 씬의 지금 대표 이미지 */
  filePath: string
}): React.JSX.Element {
  const t = useT()
  const boxRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const ringRef = useRef<HTMLDivElement | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const sessionRef = useRef<Session | null>(null)
  const pendingMask = useRef<{ session: Session; mask: HTMLImageElement | null } | null>(null)
  const [view, setView] = useState<CensorView>({ scale: 1, x: 0, y: 0 })
  const viewRef = useRef(view)
  /** 사용자가 확대·이동을 하지 않았으면 칸 크기가 바뀔 때 다시 맞춘다 */
  const fitted = useRef(true)
  const [tool, setTool] = useState<CensorTool>('paint')
  const toolRef = useRef(tool)
  const [brush, setBrush] = useStoredSetting('custom_censor_brush', BRUSH_DEFAULT, BRUSH_SETTING)
  const brushRef = useRef(brush)
  // 색 맞춤 — 붓이 처음 닿은 자리의 색과 비슷한 픽셀만 칠한다 (원본 픽셀은 켰을 때 한 번 읽어 온다)
  const [smart, setSmart] = useStoredSetting('custom_censor_smart', false, boolSetting)
  const [tolerance, setTolerance] = useStoredSetting(
    'custom_censor_tolerance',
    TOLERANCE_DEFAULT,
    TOLERANCE_SETTING
  )
  const smartRef = useRef({ on: smart, tolerance })
  const basePixels = useRef<{ path: string; pixels: Pixels } | null>(null)
  const strokeColor = useRef<[number, number, number] | null>(null)
  // 누르기·휠 처리기가 늘 지금 값을 보게 맞춰 둔다
  useLayoutEffect(() => {
    viewRef.current = view
    toolRef.current = tool
    brushRef.current = brush
    smartRef.current = { on: smart, tolerance }
  })

  // 색 맞춤을 켰거나 그림이 바뀌면 원본 픽셀을 읽어 둔다 (읽기 전에 그은 것은 보통 붓으로 칠해진다)
  const basePath = session?.basePath
  useEffect(() => {
    if (!smart || !basePath || basePixels.current?.path === basePath) return
    let alive = true
    void (async () => {
      try {
        const { dataUrl } = await window.nais.invoke('custom:censorBase', { filePath: basePath })
        const img = await loadImage(dataUrl)
        if (!alive) return
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const c = canvas.getContext('2d', { willReadFrequently: true })
        if (!c) return
        c.drawImage(img, 0, 0)
        const data = c.getImageData(0, 0, canvas.width, canvas.height)
        basePixels.current = {
          path: basePath,
          pixels: { width: data.width, height: data.height, data: data.data }
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), 'error')
      }
    })()
    return () => {
      alive = false
    }
  }, [smart, basePath])
  const [busy, setBusy] = useState<false | 'pick' | 'auto'>(false)
  // 딸깍 칠 여유(px) — 찾은 자리를 이만큼 넓혀 칠한다 (전체 딸깍도 같은 값을 쓴다)
  const [pad, setPad] = useStoredSetting(AUTO_PAD_KEY, AUTO_PAD_DEFAULT, PAD_SETTING)
  // 전체 딸깍이 칠하고 아직 확인하지 않은 그림
  const [autoPending, setAutoPending] = useState(false)
  const [undoCount, setUndoCount] = useState(0)
  const undo = useRef<ImageData[]>([])
  const [lastPick, setLastPick] = useState<{
    result: CensorPickResult
    index: number
    before: ImageData
  } | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'dirty' | 'saving' | 'saved' | 'error'>(
    'idle'
  )
  const dirty = useRef(false)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saving = useRef<Promise<void>>(Promise.resolve())
  const space = useRef(false)
  const modelPercent = useCensorStore((s) => s.modelPercent)

  const ctx = (): CanvasRenderingContext2D | null =>
    canvasRef.current?.getContext('2d', { willReadFrequently: true }) ?? null

  const fit = useCallback((): void => {
    const box = boxRef.current
    const s = sessionRef.current
    if (!box || !s) return
    setView(fitView(box.clientWidth, box.clientHeight, s.width, s.height))
    fitted.current = true
  }, [])

  // ── 저장 ────────────────────────────────────────────────
  const save = useCallback((): Promise<void> => {
    clearTimeout(saveTimer.current)
    const canvas = canvasRef.current
    const s = sessionRef.current
    if (!dirty.current || !canvas || !s) return saving.current
    dirty.current = false
    setSaveState('saving')
    // 지금 칠한 모습을 바로 떠 둔다 — 저장이 밀려도 그 뒤에 고친 것과 섞이지 않게
    const snapshot = canvasPngBase64(canvas)
    saving.current = saving.current
      .then(async () => {
        const saved = await window.nais.invoke('custom:censorSave', {
          filePath: s.opened,
          maskBase64: snapshot
        })
        s.opened = saved.filePath
        useCensorStore.getState().bump(saved.filePath)
        // 사람이 보고 저장했다 — 자동칠 표시가 빠진다
        if (sessionRef.current === s) setAutoPending(false)
        setSaveState((now) => (now === 'saving' ? 'saved' : now))
      })
      .catch((error: unknown) => {
        dirty.current = true
        setSaveState('error')
        toast(error instanceof Error ? error.message : String(error), 'error')
      })
    return saving.current
  }, [])

  const touch = (): void => {
    dirty.current = true
    setSaveState('dirty')
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => void save(), SAVE_DELAY_MS)
  }

  // ── 그림 열기 ────────────────────────────────────────────
  useEffect(() => {
    let alive = true
    void (async () => {
      // 우리 저장이 끝나기를 기다린 뒤 본다 — 저장 알림이 응답보다 먼저 와서 대표 이미지가 바뀐 것일 수 있다
      await saving.current
      if (!alive || sessionRef.current?.opened === filePath) return
      try {
        const opened = await window.nais.invoke('custom:censorOpen', { filePath })
        const mask = opened.maskBase64
          ? await loadImage(`data:image/png;base64,${opened.maskBase64}`)
          : null
        if (!alive) return
        const next: Session = {
          opened: filePath,
          basePath: opened.basePath,
          width: opened.width,
          height: opened.height
        }
        sessionRef.current = next
        pendingMask.current = { session: next, mask }
        setSession(next)
        undo.current = []
        setUndoCount(0)
        setLastPick(null)
        setAutoPending(opened.auto)
        dirty.current = false
        setSaveState('idle')
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), 'error')
      }
    })()
    return () => {
      alive = false
    }
  }, [filePath, fit])

  // 연 그림의 캔버스가 화면에 올라온 바로 뒤에 — 전에 칠해 둔 자리를 올리고 화면에 맞춘다.
  // (여는 쪽에서 다음 프레임에 하면 캔버스가 아직 없을 수 있다: 그림이 맞춰지지 않고 칠해 둔 자리도 빠진다)
  useLayoutEffect(() => {
    const pending = pendingMask.current
    const canvas = canvasRef.current
    if (!session || !canvas || pending?.session !== session) return
    pendingMask.current = null
    const c = canvas.getContext('2d', { willReadFrequently: true })
    if (c) {
      c.clearRect(0, 0, canvas.width, canvas.height)
      if (pending.mask) {
        // 저장된 마스크는 밝기 = 칠한 정도 — 흰색 + 알파로 바꿔 올린다
        c.drawImage(pending.mask, 0, 0, canvas.width, canvas.height)
        const data = c.getImageData(0, 0, canvas.width, canvas.height)
        for (let i = 0; i < data.data.length; i += 4) {
          data.data[i + 3] = data.data[i]
          data.data[i] = data.data[i + 1] = data.data[i + 2] = 255
        }
        c.putImageData(data, 0, 0)
      }
    }
    fit()
  }, [session, fit])

  // 나갈 때(다른 씬으로 넘기기·검열 끄기·닫기) 고친 것을 저장한다
  useEffect(() => () => void save(), [save])

  // 콕 찍기 모델을 미리 준비한다 (처음이면 여기서 받기 시작한다)
  useEffect(() => {
    window.nais.invoke('custom:censorWarm', undefined).catch((error: unknown) => {
      toast(error instanceof Error ? error.message : String(error), 'error')
    })
  }, [])

  // 칸 크기가 바뀌면 (창 크기·Claude 창) 맞춤 상태일 때만 다시 맞춘다
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const observer = new ResizeObserver(() => {
      if (fitted.current) fit()
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [fit])

  // ── 되돌리기 ─────────────────────────────────────────────
  const snapshot = (): ImageData | null => {
    const canvas = canvasRef.current
    return canvas ? (ctx()?.getImageData(0, 0, canvas.width, canvas.height) ?? null) : null
  }
  const pushUndo = (data: ImageData | null): void => {
    if (!data) return
    undo.current.push(data)
    if (undo.current.length > UNDO_MAX) undo.current.shift()
    setUndoCount(undo.current.length)
  }
  const undoOnce = (): void => {
    const data = undo.current.pop()
    if (!data) return
    ctx()?.putImageData(data, 0, 0)
    setUndoCount(undo.current.length)
    setLastPick(null)
    touch()
  }

  // ── 콕 찍기 ──────────────────────────────────────────────
  const drawShape = async (shape: CensorPickResult['shapes'][number]): Promise<void> => {
    const img = await loadImage(`data:image/png;base64,${shape.png}`)
    const c = ctx()
    if (!c) return
    c.globalCompositeOperation = 'source-over'
    c.drawImage(img, shape.x, shape.y)
  }
  const pick = async (x: number, y: number): Promise<void> => {
    const s = sessionRef.current
    if (!s || busy || x < 0 || y < 0 || x >= s.width || y >= s.height) return
    setBusy('pick')
    try {
      const result = await window.nais.invoke('custom:censorPick', {
        filePath: s.basePath,
        x,
        y
      })
      if (sessionRef.current !== s) return
      if (result.shapes.length === 0) {
        toast(t('ui.customCensorPickNone'), 'info')
        return
      }
      const before = snapshot()
      if (!before) return
      pushUndo(before)
      await drawShape(result.shapes[result.pick])
      setLastPick({ result, index: result.pick, before })
      touch()
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }
  // ── 딸깍 ─────────────────────────────────────────────────
  /** 원본에서 칠할 자리를 모두 찾아 한 번에 칠한다 (되돌리기 한 번). 모델 파일이 없으면 먼저 고르게 한다 */
  const autoPaint = async (): Promise<void> => {
    const s = sessionRef.current
    if (!s || busy) return
    setBusy('auto')
    try {
      let result = await window.nais.invoke('custom:censorAuto', { filePath: s.basePath, pad })
      if (result.needModel) {
        const picked = await window.nais.invoke('custom:censorAutoPickModel', undefined)
        if (picked.canceled) return
        toast(
          t('ui.customCensorAutoModelSetValue', picked.path.split(/[\\/]/).pop() ?? ''),
          'success'
        )
        result = await window.nais.invoke('custom:censorAuto', { filePath: s.basePath, pad })
      }
      if (sessionRef.current !== s) return
      if (result.shapes.length === 0) {
        toast(t('ui.customCensorAutoNone'), 'info')
        return
      }
      const before = snapshot()
      if (!before) return
      pushUndo(before)
      for (const shape of result.shapes) await drawShape(shape)
      setLastPick(null)
      touch()
      toast(t('ui.customCensorAutoDoneValue', result.shapes.length), 'success')
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }
  /** 자동칠을 봤다 — 그대로 다시 저장해 표시를 뺀다 */
  const confirmAuto = (): void => {
    dirty.current = true
    void save()
  }

  /** 방금 찍은 자리를 더 작은/큰 모양으로 바꾼다 */
  const resizePick = async (step: number): Promise<void> => {
    if (!lastPick) return
    const index = lastPick.index + step
    if (index < 0 || index >= lastPick.result.shapes.length) return
    ctx()?.putImageData(lastPick.before, 0, 0)
    await drawShape(lastPick.result.shapes[index])
    setLastPick({ ...lastPick, index })
    touch()
  }

  // ── 누르기·긋기 ──────────────────────────────────────────
  const drag = useRef<
    | { kind: 'stroke'; id: number; x: number; y: number }
    | { kind: 'pan'; id: number; px: number; py: number; view: CensorView }
    | null
  >(null)
  const local = (e: { clientX: number; clientY: number }): { px: number; py: number } => {
    const rect = boxRef.current!.getBoundingClientRect()
    return { px: e.clientX - rect.left, py: e.clientY - rect.top }
  }
  const moveRing = (px: number, py: number, show: boolean): void => {
    const ring = ringRef.current
    if (!ring) return
    const size = Math.max(4, brushRef.current * viewRef.current.scale)
    ring.style.display = show ? 'block' : 'none'
    ring.style.width = ring.style.height = `${size}px`
    ring.style.transform = `translate(${px - size / 2}px, ${py - size / 2}px)`
  }
  const strokeTo = (
    x: number,
    y: number,
    erase: boolean,
    from?: { x: number; y: number }
  ): void => {
    const c = ctx()
    if (!c) return
    const base = basePixels.current
    const s = sessionRef.current
    if (smartRef.current.on && s && base?.path === s.basePath) {
      // 색 맞춤: 선을 따라 붓 원을 촘촘히 찍되, 기준 색과 비슷한 픽셀만 바꾼다
      const radius = brushRef.current / 2
      const start = from ?? { x, y }
      strokeColor.current ??= sampleColor(base.pixels, start.x, start.y)
      const bx = Math.max(0, Math.floor(Math.min(start.x, x) - radius))
      const by = Math.max(0, Math.floor(Math.min(start.y, y) - radius))
      const bw = Math.min(s.width, Math.ceil(Math.max(start.x, x) + radius) + 1) - bx
      const bh = Math.min(s.height, Math.ceil(Math.max(start.y, y) + radius) + 1) - by
      if (bw <= 0 || bh <= 0) return
      const layer = c.getImageData(bx, by, bw, bh)
      const steps = Math.max(
        1,
        Math.ceil(Math.hypot(x - start.x, y - start.y) / Math.max(1, radius / 2))
      )
      for (let i = from ? 1 : 0; i <= (from ? steps : 0); i++) {
        const k = from ? i / steps : 0
        smartDab(
          layer,
          bx,
          by,
          base.pixels,
          start.x + (x - start.x) * k,
          start.y + (y - start.y) * k,
          radius,
          strokeColor.current,
          smartRef.current.tolerance,
          erase
        )
      }
      c.putImageData(layer, bx, by)
      return
    }
    c.globalCompositeOperation = erase ? 'destination-out' : 'source-over'
    c.strokeStyle = c.fillStyle = '#fff'
    c.lineWidth = brushRef.current
    c.lineCap = c.lineJoin = 'round'
    c.beginPath()
    if (from) {
      c.moveTo(from.x, from.y)
      c.lineTo(x, y)
      c.stroke()
    } else {
      c.arc(x, y, brushRef.current / 2, 0, Math.PI * 2)
      c.fill()
    }
  }
  const erasing = useRef(false)

  const onPointerDown = (e: React.PointerEvent): void => {
    if (!sessionRef.current || (e.button !== 0 && e.button !== 1)) return
    const { px, py } = local(e)
    const using = toolFor(toolRef.current, {
      alt: e.altKey,
      shift: e.shiftKey,
      space: space.current,
      button: e.button
    })
    if (using === 'pick') {
      const at = toImage(viewRef.current, px, py)
      void pick(at.x, at.y)
      return
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    if (using === 'pan') {
      drag.current = { kind: 'pan', id: e.pointerId, px, py, view: viewRef.current }
      return
    }
    const at = toImage(viewRef.current, px, py)
    pushUndo(snapshot())
    setLastPick(null)
    erasing.current = using === 'erase'
    strokeColor.current = null // 기준 색은 긋기 시작한 자리에서 새로 잡는다
    strokeTo(at.x, at.y, erasing.current)
    drag.current = { kind: 'stroke', id: e.pointerId, x: at.x, y: at.y }
  }
  const onPointerMove = (e: React.PointerEvent): void => {
    const { px, py } = local(e)
    const d = drag.current
    const hover = toolFor(toolRef.current, {
      alt: e.altKey,
      shift: e.shiftKey,
      space: space.current,
      button: 0
    })
    moveRing(px, py, d?.kind === 'stroke' || (!d && (hover === 'paint' || hover === 'erase')))
    // 칠하기 도구에서 Alt로 콕 찍기를 할 때 — 붓 고리가 사라지므로 십자 커서를 대신 보인다
    e.currentTarget instanceof HTMLElement &&
      (e.currentTarget.style.cursor = !d && hover === 'pick' ? 'crosshair' : '')
    if (!d || d.id !== e.pointerId) return
    if (d.kind === 'pan') {
      fitted.current = false
      setView({ ...d.view, x: d.view.x + px - d.px, y: d.view.y + py - d.py })
      return
    }
    // 빠르게 그을 때 사이 점까지 받아 매끈하게 잇는다
    const events = e.nativeEvent.getCoalescedEvents?.() ?? []
    for (const ev of events.length > 0 ? events : [e.nativeEvent]) {
      const p = local(ev)
      const at = toImage(viewRef.current, p.px, p.py)
      strokeTo(at.x, at.y, erasing.current, d)
      d.x = at.x
      d.y = at.y
    }
  }
  const onPointerUp = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    drag.current = null
    if (d.kind === 'stroke') touch()
  }

  // 휠 = 확대·축소 (커서 자리 기준), Ctrl+휠 = 붓 크기
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      if (!e.deltaY) return
      const { px, py } = local(e)
      if (e.ctrlKey || e.metaKey) {
        const next = stepBrush(brushRef.current, e.deltaY < 0)
        brushRef.current = next
        setBrush(next)
        moveRing(px, py, true)
        return
      }
      const s = sessionRef.current
      if (!s) return
      const fitScale = fitView(box.clientWidth, box.clientHeight, s.width, s.height).scale
      fitted.current = false
      setView((v) => zoomAt(v, Math.exp(-e.deltaY * 0.0015), px, py, fitScale))
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => box.removeEventListener('wheel', onWheel)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setBrush는 렌더마다 새로 만들어지지만 하는 일은 같다
  }, [])

  // 키: Space = 누르는 동안 이동, Ctrl+Z = 되돌리기, [ ] = 붓 크기. Alt는 창 메뉴로 넘어가지 않게 막는다
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const down = e.type === 'keydown'
      if (e.key === 'Alt') {
        e.preventDefault()
        return
      }
      if (e.code === 'Space') {
        space.current = down
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (!down) return
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') undoOnce()
      // D = 딸깍 (한글 자판에서는 ㅇ)
      else if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.code === 'KeyD' || e.key.toLowerCase() === 'd' || e.key === 'ㅇ')
      ) {
        if (!e.repeat) void autoPaint()
      } else if (e.key === '[' || e.key === ']') {
        const next = stepBrush(brushRef.current, e.key === ']')
        brushRef.current = next
        setBrush(next)
      } else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onKey, true)
    }
  })

  const zoomButton = (factor: number): void => {
    const box = boxRef.current
    const s = sessionRef.current
    if (!box || !s) return
    const fitScale = fitView(box.clientWidth, box.clientHeight, s.width, s.height).scale
    fitted.current = false
    setView((v) => zoomAt(v, factor, box.clientWidth / 2, box.clientHeight / 2, fitScale))
  }

  const tools: { id: CensorTool; label: string; hint: string; icon: React.ReactNode }[] = [
    {
      id: 'paint',
      label: t('ui.customCensorPaint'),
      hint: t('ui.customCensorPaintHint'),
      icon: <Brush size={22} />
    },
    {
      id: 'erase',
      label: t('ui.customCensorErase'),
      hint: t('ui.customCensorEraseHint'),
      icon: <Eraser size={22} />
    },
    {
      id: 'pick',
      label: t('ui.customCensorPick'),
      hint: t('ui.customCensorPickHint'),
      icon: <MousePointerClick size={22} />
    },
    {
      id: 'pan',
      label: t('ui.customCensorPan'),
      hint: t('ui.customCensorPanHint'),
      icon: <Hand size={22} />
    }
  ]
  const stepButton =
    'grid h-7 w-6 shrink-0 place-items-center rounded-lg transition hover:bg-white/15 disabled:pointer-events-none disabled:opacity-30'
  // 칠 여유 칸은 숫자 옆에 px까지 보이게 버튼을 조금 좁힌다
  const padButton = stepButton.replace('w-6', 'w-5')
  const status =
    modelPercent !== null
      ? t('ui.customCensorModelValue', modelPercent)
      : saveState === 'saving' || saveState === 'dirty'
        ? t('ui.customCensorSaving')
        : saveState === 'saved'
          ? t('ui.customCensorSaved')
          : saveState === 'error'
            ? t('ui.customCensorSaveFailed')
            : ''

  return (
    <div className="relative h-full w-full">
      <div
        ref={boxRef}
        data-censor-stage
        className={cn(
          'absolute inset-0 touch-none overflow-hidden rounded-lg',
          tool === 'pan' ? 'cursor-grab' : tool === 'pick' ? 'cursor-crosshair' : 'cursor-none'
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => moveRing(0, 0, false)}
        onContextMenu={(e) => e.preventDefault()}
      >
        {session && (
          <div
            className="absolute left-0 top-0 origin-top-left shadow-2xl"
            style={{
              width: session.width,
              height: session.height,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
            }}
          >
            <img
              src={imageUrl(session.basePath)}
              className="pointer-events-none absolute inset-0 h-full w-full"
              draggable={false}
              alt=""
            />
            <canvas
              // 화면에서 떼어진 뒤에도(나갈 때 저장) 캔버스를 쓸 수 있게 한 번 잡은 것을 놓지 않는다
              ref={(el) => {
                if (el) canvasRef.current = el
              }}
              width={session.width}
              height={session.height}
              className="pointer-events-none absolute inset-0 h-full w-full"
            />
          </div>
        )}
        {/* 붓 크기 고리 — 흰 그림·어두운 그림 어디서나 보이게 두 겹 */}
        <div
          ref={ringRef}
          aria-hidden
          className="pointer-events-none absolute left-0 top-0 hidden rounded-full border border-white shadow-[0_0_0_1px_rgba(0,0,0,0.7)]"
        />
      </div>

      {/* 위쪽 가운데 — 자동칠 확인 전 표시와 찾는 중 표시 */}
      <div className="pointer-events-none absolute left-1/2 top-3 flex -translate-x-1/2 flex-col items-center gap-1.5">
        {autoPending && (
          <div
            className="pointer-events-auto flex items-center gap-2 rounded-full bg-hue-amber/90 py-1 pl-3 pr-1 text-[12px] font-medium text-black shadow-lg"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {t('ui.customCensorAutoPending')}
            <button
              type="button"
              className="rounded-full bg-black/80 px-2.5 py-0.5 text-[12px] font-semibold text-white transition hover:bg-black"
              title={t('ui.customCensorAutoConfirmHint')}
              onClick={confirmAuto}
            >
              {t('ui.customCensorAutoConfirm')}
            </button>
          </div>
        )}
        {busy && (
          <div className="flex items-center gap-2 rounded-full bg-black/70 px-3 py-1.5 text-[12px]">
            <Loader2 size={14} className="animate-spin" />{' '}
            {t(busy === 'auto' ? 'ui.customCensorAutoBusy' : 'ui.customCensorPicking')}
          </div>
        )}
      </div>

      {/* 양옆 큰 버튼 — 그림 옆 빈 자리에 둔다 (손가락으로 누르기 좋게). 가운데는 넘기기 화살표 자리라 위·아래로 나눈다 */}
      <div
        role="toolbar"
        aria-label={t('ui.customCensor')}
        className="absolute -left-[76px] top-[62px] flex w-[72px] flex-col gap-1"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {tools.slice(0, 3).map((item) => (
          <RailButton
            key={item.id}
            label={item.label}
            hint={item.hint}
            active={tool === item.id}
            onClick={() => setTool(item.id)}
          >
            {item.icon}
          </RailButton>
        ))}
        {/* 딸깍 — 도구가 아니라 한 번 누르는 버튼. 아래는 칠 여유 */}
        <RailButton
          label={t('ui.customCensorAuto')}
          hint={t('ui.customCensorAutoHint')}
          disabled={!session || busy !== false}
          onClick={() => void autoPaint()}
        >
          {busy === 'auto' ? (
            <Loader2 size={22} className="animate-spin" />
          ) : (
            <WandSparkles size={22} />
          )}
        </RailButton>
        <div className="flex items-center justify-between rounded-lg bg-black/60 text-white/90">
          <button
            type="button"
            className={padButton}
            aria-label={t('ui.customCensorPadSmaller')}
            title={t('ui.customCensorPadHint')}
            disabled={pad <= AUTO_PAD_MIN}
            onClick={() => setPad(stepPad(pad, false))}
          >
            <Minus size={14} />
          </button>
          <span className="font-mono text-[11px]" title={t('ui.customCensorPadHint')}>
            {t('ui.customCensorPadValue', pad)}
          </span>
          <button
            type="button"
            className={padButton}
            aria-label={t('ui.customCensorPadBigger')}
            title={t('ui.customCensorPadHint')}
            disabled={pad >= AUTO_PAD_MAX}
            onClick={() => setPad(stepPad(pad, true))}
          >
            <Plus size={14} />
          </button>
        </div>
        {/* 붓 크기·저장 상태 — 그림을 가리지 않게 칠하기 버튼 줄에 둔다 */}
        <span
          className="rounded-lg bg-black/60 py-1 text-center font-mono text-[12px] text-white/90"
          title={t('ui.customCensorBrushHint')}
        >
          {t('ui.customCensorBrushValue', brush)}
        </span>
        {status && (
          <span
            className="break-keep px-0.5 text-center text-[10.5px] leading-tight text-white/70"
            role="status"
          >
            {status}
          </span>
        )}
      </div>
      <div
        className="absolute -left-[76px] bottom-0 flex w-[72px] flex-col gap-1"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <RailButton
          label={tools[3].label}
          hint={tools[3].hint}
          active={tool === 'pan'}
          onClick={() => setTool('pan')}
        >
          {tools[3].icon}
        </RailButton>
        <RailButton
          label={t('ui.customCensorSmart')}
          hint={t('ui.customCensorSmartHint')}
          active={smart}
          plain
          onClick={() => setSmart(!smart)}
        >
          <Pipette size={22} />
        </RailButton>
        {smart && (
          <div className="flex items-center justify-between rounded-lg bg-black/60 text-white/90">
            <button
              type="button"
              className={stepButton}
              aria-label={t('ui.customCensorToleranceSmaller')}
              title={t('ui.customCensorToleranceHint')}
              disabled={tolerance <= TOLERANCE_MIN}
              onClick={() => setTolerance(stepTolerance(tolerance, false))}
            >
              <Minus size={14} />
            </button>
            <span className="font-mono text-[11px]" title={t('ui.customCensorToleranceHint')}>
              {t('ui.customCensorToleranceValue', tolerance)}
            </span>
            <button
              type="button"
              className={stepButton}
              aria-label={t('ui.customCensorToleranceBigger')}
              title={t('ui.customCensorToleranceHint')}
              disabled={tolerance >= TOLERANCE_MAX}
              onClick={() => setTolerance(stepTolerance(tolerance, true))}
            >
              <Plus size={14} />
            </button>
          </div>
        )}
      </div>
      <div
        className="absolute -right-[76px] top-0 flex w-[72px] flex-col gap-1"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <RailButton
          label={t('ui.customCensorUndoShort')}
          hint={t('ui.customCensorUndo')}
          disabled={undoCount === 0}
          onClick={undoOnce}
        >
          <Undo2 size={22} />
        </RailButton>
        <RailButton
          label={t('ui.customCensorBrushBigger')}
          hint={t('ui.customCensorBrushHint')}
          disabled={brush >= BRUSH_MAX}
          onClick={() => setBrush(stepBrush(brush, true))}
        >
          <Plus size={22} />
        </RailButton>
        <RailButton
          label={t('ui.customCensorBrushSmaller')}
          hint={t('ui.customCensorBrushHint')}
          disabled={brush <= BRUSH_MIN}
          onClick={() => setBrush(stepBrush(brush, false))}
        >
          <Minus size={22} />
        </RailButton>
        {lastPick && lastPick.result.shapes.length > 1 && (
          <>
            <RailButton
              label={t('ui.customCensorPickBigger')}
              hint={t('ui.customCensorPickBigger')}
              disabled={lastPick.index === lastPick.result.shapes.length - 1}
              onClick={() => void resizePick(1)}
            >
              <Expand size={22} />
            </RailButton>
            <RailButton
              label={t('ui.customCensorPickSmaller')}
              hint={t('ui.customCensorPickSmaller')}
              disabled={lastPick.index === 0}
              onClick={() => void resizePick(-1)}
            >
              <Shrink size={22} />
            </RailButton>
          </>
        )}
      </div>
      <div
        className="absolute -right-[76px] bottom-0 flex w-[72px] flex-col gap-1"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <RailButton label={t('ui.zoomIn')} hint={t('ui.zoomIn')} onClick={() => zoomButton(1.4)}>
          <ZoomIn size={22} />
        </RailButton>
        <RailButton
          label={t('ui.zoomOut')}
          hint={t('ui.zoomOut')}
          onClick={() => zoomButton(1 / 1.4)}
        >
          <ZoomOut size={22} />
        </RailButton>
        <RailButton
          label={t('ui.customCensorFitShort')}
          hint={t('ui.customCensorFit')}
          onClick={fit}
        >
          <Maximize size={22} />
        </RailButton>
      </div>
    </div>
  )
}

/** 그림 옆에 세로로 놓는 큰 버튼 (아이콘 + 이름) — 검수 화면의 `검열` 켜기 버튼도 같은 모양을 쓴다 */
export function RailButton({
  label,
  hint,
  active,
  plain,
  disabled,
  onClick,
  children
}: {
  label: string
  hint: string
  /** 켜짐·고른 도구 (없으면 그냥 누르는 버튼) */
  active?: boolean
  /** 켜졌을 때 강조색 대신 흰색 (도구가 아니라 켜고 끄는 것) */
  plain?: boolean
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={hint}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex h-[54px] w-full shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] leading-none transition disabled:pointer-events-none disabled:opacity-30',
        active
          ? plain
            ? 'bg-white font-semibold text-black'
            : 'bg-accent font-semibold text-on-accent'
          : 'bg-white/10 text-white/90 hover:bg-white/20'
      )}
    >
      {children}
      <span className="max-w-full truncate px-1">{label}</span>
    </button>
  )
}
