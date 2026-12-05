import { dirname, isAbsolute, resolve } from 'path'
import type { WatchRequestEvent } from '../../shared/types'
import { t } from '../i18n'
import { listPresets } from '../scenes/repo'
import { runAutoCensorPreset, setAutoModelPath } from './censor-auto'

/**
 * [custom] 요청 파일로 딸깍 검열.
 * - `{ "action": "censorModel", "path": "F:\\…\\model.onnx" }` — 딸깍 모델 파일을 바꾼다 (써 볼 수 있는 파일일 때만).
 *   상대 경로는 요청 파일 기준. 학습 방에서 새 모델을 만들면 이걸로 넣는다.
 * - `{ "action": "autoCensor", "preset": "이름", "tag": "censored" }` — 전체 딸깍. tag가 없으면 설정한 대상 태그.
 *   결과(칠함·이미 검열·찾은 곳 없음·의심·실패)는 결과 파일의 autoCensor에 남는다.
 */

type Body = Record<string, unknown>
const norm = (s: string): string => s.normalize('NFC').trim().toLowerCase()

/** 딸깍 요청이면 처리하고 true (결과와 오류는 event에 적는다) */
export async function runCensorRequest(
  body: Body,
  event: WatchRequestEvent,
  requestPath: string
): Promise<boolean> {
  if (body.action === 'censorModel') {
    const raw = typeof body.path === 'string' ? body.path.trim() : ''
    if (!raw) {
      event.errors.push(t('ui.customAutoCensorNoModel'))
      return true
    }
    const path = isAbsolute(raw) ? raw : resolve(dirname(requestPath), raw)
    event.censorModel = await setAutoModelPath(path)
    return true
  }
  if (body.action === 'autoCensor') {
    const name = typeof body.preset === 'string' ? body.preset.trim() : ''
    if (!name) {
      event.errors.push(t('ui.customRequestNoPreset'))
      return true
    }
    const presets = listPresets()
    const preset =
      presets.find((p) => p.name.trim() === name) ??
      presets.find((p) => norm(p.name) === norm(name))
    if (!preset) {
      event.errors.push(t('ui.customRequestPresetNotFoundValue', name))
      return true
    }
    const tag = typeof body.tag === 'string' && body.tag.trim() ? body.tag : undefined
    event.autoCensor = await runAutoCensorPreset(preset.id, { tagText: tag })
    return true
  }
  return false
}
