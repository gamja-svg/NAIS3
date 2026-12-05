import { existsSync, readFileSync, statSync } from 'fs'
import { createRequire } from 'node:module'
import { extname } from 'path'
import type * as Ort from 'onnxruntime-node'
import type {
  AutoCensorPlan,
  AutoCensorProgress,
  AutoCensorSummary,
  CensorAutoResult,
  CensorPickResult
} from '../../shared/types'
import {
  AUTO_PAD_DEFAULT,
  AUTO_PAD_KEY,
  AUTO_PAD_MAX,
  AUTO_PAD_MIN
} from '../../shared/custom-censor-auto'
import { getSetting, setSetting } from '../db/settings'
import { t } from '../i18n'
import { isMemoryPath } from '../images/storage'
import { getPresetName, listScenes } from '../scenes/repo'
import sharp from '../sharp'
import { censorStateOf, imagePayloadOf, saveCensorAuto } from './censor'
import {
  AUTO_CHANNELS,
  AUTO_CLASSES,
  AUTO_MASK_COEFS,
  AUTO_SIZE,
  AUTO_SUSPECT,
  decodeAuto,
  dilate,
  hasTag,
  letterboxInput,
  letterboxOf,
  parseTags,
  positivePrompt,
  unionAlpha,
  type AutoDecodeResult,
  type MaskRegion
} from './censor-auto-core'

/**
 * [custom] 딸깍 검열 — 관리자 검열본으로 더 가르친 감지 모델(YOLO 분할, ONNX)로 칠할 자리를 한 번에 찾는다.
 *
 * - 모델 파일은 설치 파일에 넣지 않는다 (관리자 데이터로 만든 개인 모델). 관리자 PC의 .onnx 경로를 설정에 두고 읽는다.
 *   경로는 파일 고르기나 요청 파일(`censorModel`)로 바꾼다. 파일이 바뀌면(크기·수정 시각) 다시 읽는다.
 * - 한 장 딸깍: 검열 화면의 원본에서 찾아 칠할 모양(흰색 + 알파 PNG)을 돌려준다 — 칠하고 저장하는 건 화면이 한다.
 * - 전체 딸깍: 프리셋의 씬마다 대표 이미지를 본다. 긍정 프롬프트에 대상 태그(기본 censored)가 있으면 칠해서
 *   새 그림으로 저장하고 '확인 전 자동칠'로 표시한다. 태그가 없으면 칠하지 않고 의심만 알린다.
 *   이미 칠한 그림은 건드리지 않는다.
 */

export const AUTO_MODEL_KEY = 'custom_censor_auto_model'
export const AUTO_TAG_KEY = 'custom_censor_auto_tag'

export function getAutoModelPath(): string {
  return getSetting(AUTO_MODEL_KEY) ?? ''
}

export function getAutoPad(): number {
  const raw = getSetting(AUTO_PAD_KEY)
  if (raw === null || raw.trim() === '') return AUTO_PAD_DEFAULT
  const n = Number(raw)
  return Number.isInteger(n) && n >= AUTO_PAD_MIN && n <= AUTO_PAD_MAX ? n : AUTO_PAD_DEFAULT
}

export function getAutoTagText(): string {
  return parseTags(getSetting(AUTO_TAG_KEY)).join(', ')
}

export function setAutoTagText(text: string): string {
  const tags = parseTags(text)
  setSetting(AUTO_TAG_KEY, tags.join(', '))
  return tags.join(', ')
}

interface Model {
  ort: typeof Ort
  session: Ort.InferenceSession
  input: string
}

let model: Promise<Model> | null = null
let modelKey = ''

function modelFile(): string | null {
  const path = getAutoModelPath()
  return path && existsSync(path) ? path : null
}

function loadModel(path: string): Promise<Model> {
  const st = statSync(path)
  const key = `${path}|${st.size}|${st.mtimeMs}`
  if (model && modelKey === key) return model
  modelKey = key
  const loading = (async (): Promise<Model> => {
    // 실행할 때 불러온다 — 이 모듈을 못 읽는 환경에서도 앱의 다른 기능은 그대로 돌게
    const ort = createRequire(__filename)('onnxruntime-node') as typeof Ort
    const session = await ort.InferenceSession.create(path, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all'
    })
    return { ort, session, input: session.inputNames[0] }
  })()
  model = loading
  // 실패하면 다음에 다시 읽어 본다
  loading.catch(() => {
    if (model === loading) {
      model = null
      modelKey = ''
    }
  })
  return loading
}

export interface AutoCensorPicture {
  width: number
  height: number
  /** RGB (3채널) */
  rgb: Buffer
}
type Picture = AutoCensorPicture

/** 그림 한 장을 보고 칠할 부위를 돌려주는 것 (보통은 모델 파일, 시험에서는 바꿔 끼운다) */
export type AutoCensorDetector = (
  path: string
) => Promise<{ pic: AutoCensorPicture; result: AutoDecodeResult }>

let detectorOverride: AutoCensorDetector | null = null
/** 시험용 — 모델 파일 대신 쓸 감지를 끼운다 (null = 모델 파일) */
export function setAutoCensorDetector(detector: AutoCensorDetector | null): void {
  detectorOverride = detector
}

/** 쓸 감지 — 모델 파일이 없으면 null */
async function getDetector(): Promise<AutoCensorDetector | null> {
  if (detectorOverride) return detectorOverride
  const path = modelFile()
  if (!path) return null
  const m = await loadModel(path)
  return (file) => detect(file, m)
}

export async function readPicture(path: string): Promise<Picture> {
  // 파일을 먼저 읽어 넘긴다 — 경로로 열면 sharp(libvips)가 파일을 열어 둔 채 캐시해서
  // Windows에서 그 그림을 지우거나 옮길 수 없게 된다 (전체 딸깍은 많은 그림을 연다)
  const { data, info } = await sharp(readFileSync(path))
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, rgb: data }
}

/** 그림 한 장을 모델에 넣어 칠할 부위를 찾는다 (넓히기 전) */
async function detect(
  path: string,
  model: Model
): Promise<{ pic: Picture; result: AutoDecodeResult }> {
  const pic = await readPicture(path)
  const box = letterboxOf(pic.width, pic.height)
  const input = letterboxInput(pic.rgb, pic.width, pic.height, box)
  const out = await model.session.run({
    [model.input]: new model.ort.Tensor('float32', input, [1, 3, AUTO_SIZE, AUTO_SIZE])
  })
  const tensors = Object.values(out)
  const det = tensors.find((x) => x.dims.length === 3)
  const proto = tensors.find((x) => x.dims.length === 4)
  if (!det || !proto || det.dims[1] !== AUTO_CHANNELS || proto.dims[1] !== AUTO_MASK_COEFS)
    throw new Error(t('ui.customAutoCensorBadModelValue', det ? det.dims.join('×') : '?'))
  const result = decodeAuto(
    det.data as Float32Array,
    Number(det.dims[2]),
    proto.data as Float32Array,
    Number(proto.dims[2]),
    Number(proto.dims[3]),
    box,
    pic.rgb,
    pic.width,
    pic.height
  )
  return { pic, result }
}

/** 모델 파일이 이 기능에 맞는지 — 작은 그림 한 장을 넣어 출력 꼴을 본다 */
export async function checkAutoModel(path: string): Promise<void> {
  if (!existsSync(path) || extname(path).toLowerCase() !== '.onnx')
    throw new Error(t('ui.customAutoCensorNoModelFileValue', path))
  const m = await loadModel(path)
  const blank = Buffer.alloc(64 * 64 * 3, 128)
  const box = letterboxOf(64, 64)
  const out = await m.session.run({
    [m.input]: new m.ort.Tensor('float32', letterboxInput(blank, 64, 64, box), [
      1,
      3,
      AUTO_SIZE,
      AUTO_SIZE
    ])
  })
  const tensors = Object.values(out)
  const det = tensors.find((x) => x.dims.length === 3)
  const proto = tensors.find((x) => x.dims.length === 4)
  if (!det || !proto || det.dims[1] !== AUTO_CHANNELS || proto.dims[1] !== AUTO_MASK_COEFS)
    throw new Error(t('ui.customAutoCensorBadModelValue', det ? det.dims.join('×') : '?'))
}

/** 모델 파일을 바꾼다 — 써 볼 수 있는 파일일 때만 */
export async function setAutoModelPath(path: string): Promise<string> {
  await checkAutoModel(path)
  setSetting(AUTO_MODEL_KEY, path)
  return path
}

/** 칠할 자리를 흰색 + 알파 PNG 모양으로 (화면이 칠 레이어에 그대로 그린다) */
async function regionShape(region: MaskRegion): Promise<CensorPickResult['shapes'][number]> {
  const alpha = Buffer.alloc(region.width * region.height)
  for (let i = 0; i < alpha.length; i++) alpha[i] = region.data[i] ? 255 : 0
  const raw = { raw: { width: region.width, height: region.height, channels: 1 as const } }
  const png = await sharp(alpha, raw).joinChannel(alpha, raw).png().toBuffer()
  return {
    x: region.x,
    y: region.y,
    width: region.width,
    height: region.height,
    png: png.toString('base64')
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100

/** 한 장 딸깍 — 그림(원본)에서 칠할 모양들을 찾는다. 모델 파일이 없으면 needModel */
export async function autoCensorShapes(filePath: string, pad?: number): Promise<CensorAutoResult> {
  const padding =
    pad !== undefined && Number.isInteger(pad) && pad >= AUTO_PAD_MIN && pad <= AUTO_PAD_MAX
      ? pad
      : getAutoPad()
  const detector = await getDetector()
  if (!detector) return { needModel: true, shapes: [], found: [], whiteSkipped: 0 }
  const { pic, result } = await detector(filePath)
  return {
    shapes: await Promise.all(
      result.found.map((f) => regionShape(dilate(f.region, padding, pic.width, pic.height)))
    ),
    found: result.found.map((f) => ({ part: AUTO_CLASSES[f.cls], conf: round2(f.conf) })),
    whiteSkipped: result.whiteSkipped
  }
}

// ── 전체 딸깍 ────────────────────────────────────────────────

export interface AutoCensorHooks {
  progress?: (progress: AutoCensorProgress) => void
  /** 씬에 칠한 그림을 저장했다 (목록·카드 새로 고침) */
  painted?: (sceneId: number, filePath: string) => void
}

let hooks: AutoCensorHooks = {}
export function setAutoCensorHooks(next: AutoCensorHooks): void {
  hooks = next
}

let running = false
let cancelRequested = false

/** 돌고 있는 전체 딸깍을 멈춘다 (지금 장까지 하고 멈춘다) */
export function cancelAutoCensor(): boolean {
  if (running) cancelRequested = true
  return running
}

export function isAutoCensorRunning(): boolean {
  return running
}

/** 대표 이미지가 칠할 대상인지 — 그림이 없음·이미 칠함·태그 있음·태그 없음 */
function sceneKind(
  thumbnailPath: string,
  tags: string[]
): 'noImage' | 'already' | 'tagged' | 'untagged' {
  if (!thumbnailPath || isMemoryPath(thumbnailPath) || !existsSync(thumbnailPath)) return 'noImage'
  if (censorStateOf(thumbnailPath)) return 'already'
  return hasTag(positivePrompt(imagePayloadOf(thumbnailPath)), tags) ? 'tagged' : 'untagged'
}

/** 누르기 전에 보여 줄 수 — 모델 없이 DB만 본다 */
export function planAutoCensor(presetId: number, tagText?: string): AutoCensorPlan {
  const tags = parseTags(tagText ?? getSetting(AUTO_TAG_KEY))
  const plan: AutoCensorPlan = {
    preset: getPresetName(presetId) ?? '',
    total: 0,
    tagged: 0,
    untagged: 0,
    already: 0,
    noImage: 0,
    tags: tags.join(', '),
    model: modelFile() ?? ''
  }
  for (const scene of listScenes(presetId)) {
    plan.total++
    plan[sceneKind(scene.thumbnailPath, tags)]++
  }
  return plan
}

/**
 * 프리셋의 씬을 한 장씩 본다. 태그가 있으면 칠하고, 없으면 확신도 AUTO_SUSPECT 이상일 때 의심으로 올린다.
 * 한 번에 하나만 돈다.
 */
export async function runAutoCensorPreset(
  presetId: number,
  opts: { tagText?: string } = {}
): Promise<AutoCensorSummary> {
  if (running) throw new Error(t('ui.customAutoCensorBusy'))
  const preset = getPresetName(presetId)
  if (preset == null) throw new Error(t('ui.customRequestPresetNotFoundValue', String(presetId)))
  // 모델을 읽는 사이에 또 누르지 않게 먼저 잡아 둔다
  running = true
  let detector: AutoCensorDetector | null
  try {
    detector = await getDetector()
  } catch (e) {
    running = false
    throw e
  }
  if (!detector) {
    running = false
    throw new Error(t('ui.customAutoCensorNoModel'))
  }
  const tags = parseTags(opts.tagText ?? getSetting(AUTO_TAG_KEY))
  const pad = getAutoPad()
  cancelRequested = false
  let done = 0
  let total = 0
  const summary: AutoCensorSummary = {
    presetId,
    preset,
    tags: tags.join(', '),
    total: 0,
    painted: [],
    already: 0,
    none: [],
    untagged: 0,
    suspects: [],
    failed: [],
    noImage: 0,
    canceled: false
  }
  try {
    const scenes = listScenes(presetId)
    summary.total = total = scenes.length
    for (const scene of scenes) {
      if (cancelRequested) {
        summary.canceled = true
        break
      }
      hooks.progress?.({ presetId, preset, done, total, scene: scene.name })
      try {
        const kind = sceneKind(scene.thumbnailPath, tags)
        if (kind === 'noImage') summary.noImage++
        else if (kind === 'already') summary.already++
        else {
          const { pic, result } = await detector(scene.thumbnailPath)
          if (kind === 'untagged') {
            summary.untagged++
            const top = result.found.find((f) => f.conf >= AUTO_SUSPECT)
            if (top)
              summary.suspects.push({
                scene: scene.name,
                part: AUTO_CLASSES[top.cls],
                conf: round2(top.conf)
              })
          } else if (result.found.length === 0) summary.none.push(scene.name)
          else {
            const alpha = unionAlpha(
              result.found.map((f) => dilate(f.region, pad, pic.width, pic.height)),
              pic.width,
              pic.height
            )
            const saved = await saveCensorAuto(scene.thumbnailPath, alpha)
            if (saved.created) {
              summary.painted.push(scene.name)
              if (saved.sceneId != null) hooks.painted?.(saved.sceneId, saved.filePath)
            } else summary.already++
          }
        }
      } catch (e) {
        summary.failed.push({
          scene: scene.name,
          reason: e instanceof Error ? e.message : String(e)
        })
      }
      done++
    }
    return summary
  } finally {
    running = false
    cancelRequested = false
    // 끝났거나 멈췄거나 실패했어도 화면의 진행 표시를 끈다
    hooks.progress?.({ presetId, preset, done, total, scene: '', finished: true })
  }
}
