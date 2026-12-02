import { planSceneRenames, renamePlanOk } from '../../shared/custom-scene-request'
import type { ScenePreset, WatchRequestEvent } from '../../shared/types'
import { getDb } from '../db'
import { t } from '../i18n'
import { createPreset, listPresets, sortPresetScenesByNumber } from '../scenes/repo'

/**
 * [custom] 요청 파일로 씬 치우기·번호 바꾸기.
 * - `{ "action": "deleteScenes", "preset": "이름", "scenes": ["003", ...] }`
 *   씬을 지우지 않고 `삭제대기` 프리셋으로 옮긴다 (이름 앞에 원래 프리셋 이름). 그림도 그대로 따라간다.
 *   진짜 삭제는 사람이 화면에서 한다.
 * - `{ "action": "renameScenes", "preset": "이름", "rename": [{ "from": "010", "to": "009" }, ...], "sort": true }`
 *   씬 이름을 한꺼번에 바꾼다. 하나라도 문제가 있으면 아무것도 바꾸지 않는다. 끝나면 번호순 정렬 (sort: false로 끔).
 */
export const HOLD_PRESET = '삭제대기'

type Body = Record<string, unknown>
const norm = (s: string): string => s.normalize('NFC').trim().toLowerCase()
const exact = (s: string): string => s.normalize('NFC').trim()

function findPreset(body: Body, errors: string[]): ScenePreset | null {
  const name = typeof body.preset === 'string' ? body.preset.trim() : ''
  if (!name) {
    errors.push(t('ui.customRequestNoPreset'))
    return null
  }
  const presets = listPresets()
  const preset =
    presets.find((p) => p.name.trim() === name) ?? presets.find((p) => norm(p.name) === norm(name))
  if (!preset) errors.push(t('ui.customRequestPresetNotFoundValue', name))
  return preset ?? null
}

function sceneRows(presetId: number): { id: number; name: string }[] {
  return getDb()
    .prepare('SELECT id, name FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id')
    .all(presetId) as { id: number; name: string }[]
}

/** 씬 요청이면 처리하고 true (결과와 오류는 event에 적는다) */
export function runSceneRequest(body: Body, event: WatchRequestEvent): boolean {
  if (body.action === 'deleteScenes') {
    removeScenes(body, event)
    return true
  }
  if (body.action === 'renameScenes') {
    renameScenes(body, event)
    return true
  }
  return false
}

function removeScenes(body: Body, event: WatchRequestEvent): void {
  const preset = findPreset(body, event.errors)
  const names = (Array.isArray(body.scenes) ? body.scenes : [])
    .filter((n): n is string => typeof n === 'string' && n.trim() !== '')
    .map(exact)
  if (names.length === 0) event.errors.push(t('ui.customRequestNoScenes'))
  if (!preset || names.length === 0) return
  if (norm(preset.name) === norm(HOLD_PRESET)) {
    event.errors.push(t('ui.customRequestHoldPresetValue', HOLD_PRESET))
    return
  }
  const rows = sceneRows(preset.id)
  const moved: { id: number; name: string }[] = []
  const missing: string[] = []
  for (const name of new Set(names)) {
    const found = rows.filter((r) => exact(r.name) === name)
    if (found.length === 0) missing.push(name)
    else if (found.length > 1) event.errors.push(t('ui.customRequestSceneAmbiguousValue', name))
    else moved.push(found[0])
  }
  for (const name of missing) event.errors.push(t('ui.customRequestSceneNotFoundValue', name))
  let holdId = 0
  if (moved.length > 0) {
    const db = getDb()
    holdId =
      listPresets().find((p) => norm(p.name) === norm(HOLD_PRESET))?.id ?? createPreset(HOLD_PRESET)
    const max = db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM gen_scenes WHERE preset_id = ?')
      .get(holdId) as { m: number }
    const move = db.prepare(
      'UPDATE gen_scenes SET preset_id = ?, name = ?, sort_order = ?, reserve_count = 0, reserve_json = NULL WHERE id = ?'
    )
    db.transaction(() =>
      moved.forEach((scene, i) =>
        move.run(holdId, `${preset.name} ${scene.name}`, max.m + 1 + i, scene.id)
      )
    )()
  }
  event.removed = {
    presetId: preset.id,
    preset: preset.name,
    to: HOLD_PRESET,
    toPresetId: holdId,
    scenes: moved.map((s) => s.name),
    missing
  }
}

function renameScenes(body: Body, event: WatchRequestEvent): void {
  const preset = findPreset(body, event.errors)
  const pairs = (Array.isArray(body.rename) ? body.rename : [])
    .filter(
      (p): p is { from: string; to: string } =>
        !!p &&
        typeof p === 'object' &&
        typeof (p as Body).from === 'string' &&
        typeof (p as Body).to === 'string' &&
        ((p as Body).from as string).trim() !== '' &&
        ((p as Body).to as string).trim() !== ''
    )
    .map((p) => ({ from: p.from, to: p.to }))
  if (pairs.length === 0) event.errors.push(t('ui.customRequestNoScenes'))
  if (!preset || pairs.length === 0) return
  const plan = planSceneRenames(sceneRows(preset.id), pairs)
  for (const name of plan.missing) event.errors.push(t('ui.customRequestSceneNotFoundValue', name))
  for (const name of plan.ambiguous)
    event.errors.push(t('ui.customRequestSceneAmbiguousValue', name))
  for (const name of plan.conflicts)
    event.errors.push(t('ui.customRequestSceneConflictValue', name))
  const ok = renamePlanOk(plan)
  let moved = 0
  if (ok) {
    const db = getDb()
    const rename = db.prepare('UPDATE gen_scenes SET name = ? WHERE id = ?')
    db.transaction(() => plan.changes.forEach((c) => rename.run(c.to, c.id)))()
    if (body.sort !== false) moved = sortPresetScenesByNumber(preset.id).moved
  }
  event.renamed = {
    presetId: preset.id,
    preset: preset.name,
    applied: ok,
    scenes: ok ? plan.changes.map(({ from, to }) => ({ from, to })) : [],
    moved
  }
}
