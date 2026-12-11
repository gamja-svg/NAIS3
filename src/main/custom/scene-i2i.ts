import { existsSync, readFileSync } from 'fs'
import { isAbsolute } from 'path'
import type { GenerationRequest, SceneImg2Img } from '../../shared/types'
import { t } from '../i18n'
import { isMemoryPath } from '../images/storage'
import { getScene, getSceneImg2Img, sceneCoverByName } from '../scenes/repo'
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

/** 씬 요청에 i2i 원본을 싣는다 — 씬에 i2i 설정이 없거나 이미 원본이 있으면 그대로 */
export async function withSceneImg2Img(
  request: GenerationRequest,
  queueState: SceneQueueState,
  signal?: AbortSignal
): Promise<GenerationRequest> {
  if (request.sceneId === undefined || request.source) return request
  const config = getSceneImg2Img(request.sceneId)
  if (!config) return request
  const scene = getScene(request.sceneId)
  if (!scene) return request
  const file = await resolveI2iFile(scene.presetId, config, queueState, signal)
  let png: { data: Buffer; info: { width: number; height: number } }
  try {
    // 파일을 읽어 넘긴다 — 경로로 열면 Windows에서 그림이 잠긴 채로 남을 수 있다
    png = await sharp(readFileSync(file))
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer({ resolveWithObject: true })
  } catch {
    throw new Error(t('ui.customSceneI2iBadImageValue', file))
  }
  return {
    ...request,
    width: png.info.width,
    height: png.info.height,
    source: {
      imageBase64: png.data.toString('base64'),
      strength: config.strength,
      noise: config.noise
    }
  }
}
