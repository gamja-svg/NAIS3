import { existsSync, readFileSync } from 'fs'
import { isAbsolute } from 'path'
import { modelCapabilities } from '../../shared/nai-models'
import {
  clampReferenceStrength,
  referencesSentFor,
  referenceTypeForModel
} from '../../shared/precise-reference'
import type { GenerationRequest, SceneImg2Img } from '../../shared/types'
import type { CharacterReferenceOptions } from '../nai/payload'
import { prepareReferenceImage } from '../refs/reference-image'
import { t } from '../i18n'
import { isMemoryPath } from '../images/storage'
import {
  getScene,
  getSceneCharacters,
  getSceneImg2Img,
  isSceneReferencesOff,
  sceneCoverByName
} from '../scenes/repo'
import sharp from '../sharp'

/**
 * [custom] 씬별 i2i — 씬 JSON의 `img2img` 칸을 켠 씬은 원본 그림을 실어 i2i로 보낸다.
 * source가 절대 경로면 그 파일, 아니면 같은 프리셋의 씬 이름(번호) — 그 씬의 대표 그림.
 * 크기는 원본 그림 크기를 따른다 (64 배수 맞춤은 생성 파이프라인이 한다).
 * 사이드바에서 i2i 원본을 이미 골라 둔 요청은 건드리지 않는다.
 */

export type SceneQueueState = (sceneId: number) => {
  state: 'generating' | 'pending' | null
  parallel: boolean
}

const WAIT_STEP_MS = 2000
const WAIT_LIMIT_MS = 10 * 60 * 1000

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error('aborted'))
      },
      { once: true }
    )
  })

/** source가 그림 경로인지 (아니면 씬 이름) */
export function isPathSource(source: string): boolean {
  return isAbsolute(source) || /^[a-z]:[\\/]/i.test(source) || source.startsWith('\\\\')
}

/**
 * 원본 그림 파일 경로를 찾는다. 원본 씬을 지금 뽑는 중이면(동시 생성이면 기다리는 중이어도) 끝날 때까지 기다린다.
 */
export async function resolveI2iFile(
  presetId: number,
  config: SceneImg2Img,
  queueState: SceneQueueState,
  signal?: AbortSignal,
  waitStepMs = WAIT_STEP_MS
): Promise<string> {
  if (isPathSource(config.source)) {
    if (!existsSync(config.source))
      throw new Error(t('ui.customSceneI2iFileMissingValue', config.source))
    return config.source
  }
  const started = Date.now()
  for (;;) {
    const found = sceneCoverByName(presetId, config.source)
    if (!found) throw new Error(t('ui.customSceneI2iNoSceneValue', config.source))
    if (found.file && !isMemoryPath(found.file) && existsSync(found.file)) return found.file
    const { state, parallel } = queueState(found.sceneId)
    const wait = state === 'generating' || (state === 'pending' && parallel)
    if (!wait || Date.now() - started > WAIT_LIMIT_MS)
      throw new Error(t('ui.customSceneI2iNoImageValue', config.source))
    await sleep(waitStepMs, signal)
  }
}

/** 씬 요청에 i2i 원본을 싣는 결과 — warning: 뽑기는 하지만 알려 둘 것 */
export interface SceneI2iResult {
  request: GenerationRequest
  warning?: string
}

/** 그림 파일을 PNG로 — keepAlpha면 투명을 살리고, 아니면 흰 바탕에 깐다 */
async function pngOf(
  file: string,
  keepAlpha: boolean
): Promise<{ data: Buffer; info: { width: number; height: number } }> {
  // 파일을 읽어 넘긴다 — 경로로 열면 Windows에서 그림이 잠긴 채로 남을 수 있다
  const img = sharp(readFileSync(file))
  return (keepAlpha ? img : img.flatten({ background: '#ffffff' }))
    .png()
    .toBuffer({ resolveWithObject: true })
}

/**
 * 씬 요청에 i2i 원본을 싣는다 — 씬에 i2i 설정이 없거나 이미 원본이 있으면 그대로.
 * mask가 있으면 인페인트(흰색 = 다시 그릴 곳). 마스크 크기가 원본과 다르면 원본 크기로 늘리고 warning.
 * 투명 배경 씬은 원본의 투명을 살려 보낸다.
 */
export async function withSceneImg2Img(
  request: GenerationRequest,
  queueState: SceneQueueState,
  signal?: AbortSignal
): Promise<SceneI2iResult> {
  if (request.sceneId === undefined || request.source) return { request }
  const config = getSceneImg2Img(request.sceneId)
  if (!config) return { request }
  const scene = getScene(request.sceneId)
  if (!scene) return { request }
  const file = await resolveI2iFile(scene.presetId, config, queueState, signal)
  let png: { data: Buffer; info: { width: number; height: number } }
  try {
    png = await pngOf(file, Boolean(scene.transparent))
  } catch {
    throw new Error(t('ui.customSceneI2iBadImageValue', file))
  }
  let maskBase64: string | undefined
  let warning: string | undefined
  if (config.mask) {
    if (!existsSync(config.mask))
      throw new Error(t('ui.customSceneI2iMaskMissingValue', config.mask))
    let mask: { data: Buffer; info: { width: number; height: number } }
    try {
      mask = await pngOf(config.mask, false)
    } catch {
      throw new Error(t('ui.customSceneI2iBadMaskValue', config.mask))
    }
    if (mask.info.width !== png.info.width || mask.info.height !== png.info.height) {
      warning = t(
        'ui.customSceneI2iMaskResizedValue',
        `${mask.info.width}×${mask.info.height}`,
        `${png.info.width}×${png.info.height}`
      )
      mask = await sharp(mask.data)
        .resize(png.info.width, png.info.height, { fit: 'fill' })
        .png()
        .toBuffer({ resolveWithObject: true })
    }
    maskBase64 = mask.data.toString('base64')
  }
  return {
    request: {
      ...request,
      width: png.info.width,
      height: png.info.height,
      source: {
        imageBase64: png.data.toString('base64'),
        strength: config.strength,
        noise: config.noise,
        ...(maskBase64 ? { maskBase64 } : {})
      }
    },
    ...(warning ? { warning } : {})
  }
}

/**
 * [custom] 씬별 캐릭터 프롬프트 — 씬에 인물을 넣어 두었으면 사이드바 캐릭터 대신 그 인물들로 보낸다.
 * 위치(x·y)가 있는 인물이 하나라도 있으면 위치 지정(use_coords), 위치 없는 인물은 가운데.
 */
export function withSceneCharacters(request: GenerationRequest): GenerationRequest {
  if (request.sceneId === undefined) return request
  const chars = getSceneCharacters(request.sceneId)
  if (chars.length === 0) return request
  return {
    ...request,
    characterPrompts: chars.map((c) => ({
      prompt: c.prompt,
      negativePrompt: c.negativePrompt,
      enabled: true,
      ...(c.x !== undefined && c.y !== undefined ? { center: { x: c.x, y: c.y } } : {})
    })),
    useCoords: chars.some((c) => c.x !== undefined && c.y !== undefined)
  }
}

/** [custom] 씬에 인물별 레퍼런스가 있는지 — 있으면 사이드바 레퍼런스 대신 이것만 보낸다 */
export function hasSceneCharacterRefs(sceneId: number | undefined): boolean {
  return sceneId !== undefined && getSceneCharacters(sceneId).some((c) => c.reference)
}

/** [custom] 인물별 레퍼런스의 종류 (Anlas 계산용) — 씬에 없으면 null */
export function sceneCharacterRefTypes(
  sceneId: number | undefined
): CharacterReferenceOptions['referenceType'][] | null {
  if (!hasSceneCharacterRefs(sceneId)) return null
  return getSceneCharacters(sceneId!)
    .filter((c) => c.reference)
    .map((c) => c.reference!.type ?? 'character')
}

/**
 * [custom] 인물별 레퍼런스(시험) — 씬 인물 칸의 reference를 보낼 레퍼런스로 만든다.
 * 씬에 없으면 null(사이드바 레퍼런스를 그대로 쓴다). 레퍼런스를 끈 씬·V5 인페인트는 빈 목록.
 * bind면 그 인물 순서(bindTo)를 적어, 요청의 char_captions에 그 인물 프롬프트·위치가 들어간다.
 */
export async function sceneCharacterRefs(
  sceneId: number | undefined,
  model: string,
  hasMask: boolean
): Promise<CharacterReferenceOptions[] | null> {
  if (!hasSceneCharacterRefs(sceneId)) return null
  if (!referencesSentFor(model, hasMask) || isSceneReferencesOff(sceneId!)) return []
  const mode = modelCapabilities(model).characterReferenceImages
  const out: CharacterReferenceOptions[] = []
  const chars = getSceneCharacters(sceneId!)
  for (let i = 0; i < chars.length; i++) {
    const ref = chars[i].reference
    if (!ref) continue
    const referenceType = referenceTypeForModel(ref.type ?? 'character', model)
    if (!referenceType) continue
    if (!existsSync(ref.image))
      throw new Error(t('ui.customSceneCharRefMissingValue', i + 1, ref.image))
    let imageBase64: string
    try {
      imageBase64 = await prepareReferenceImage(sharp, readFileSync(ref.image), mode)
    } catch {
      throw new Error(t('ui.customSceneCharRefBadValue', i + 1, ref.image))
    }
    out.push({
      referenceType,
      strength: clampReferenceStrength(ref.strength ?? 1, model),
      fidelity: ref.fidelity ?? 1,
      imageBase64,
      ...(ref.bind === false ? {} : { bindTo: i })
    })
  }
  return out
}
