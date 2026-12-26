import { planSceneRenames, renamePlanOk } from '../../shared/custom-scene-request'
import type { ScenePreset, WatchRequestEvent } from '../../shared/types'
import { getDb } from '../db'
import { t } from '../i18n'
import { basename, extname } from 'path'
import { sceneNumberKey } from '../../shared/custom-scene-order'
import {
  clearScenesPending,
  createPreset,
  listPresets,
  listScenes,
  pinSceneCover,
  sortPresetScenesByNumber
} from '../scenes/repo'
import { copyScenes, pushBackToOrigin } from './scene-copy'
import { pinCovers, setPresetKeepCover, unpinSceneCovers } from './keep-cover'

/**
 * [custom] 요청 파일로 씬 치우기·번호 바꾸기.
 * - `{ "action": "deleteScenes", "preset": "이름", "scenes": ["003", ...] }`
 *   씬을 지우지 않고 `삭제대기` 프리셋으로 옮긴다 (이름 앞에 원래 프리셋 이름). 그림도 그대로 따라간다.
 *   진짜 삭제는 사람이 화면에서 한다.
 * - `{ "action": "renameScenes", "preset": "이름", "rename": [{ "from": "010", "to": "009" }, ...], "sort": true }`
 *   씬 이름을 한꺼번에 바꾼다. 하나라도 문제가 있으면 아무것도 바꾸지 않는다. 끝나면 번호순 정렬 (sort: false로 끔).
 * - `{ "action": "clearChanged", "preset": "이름", "scenes": [...] | "range": "101-250" }`
 *   '변경 후 미생성' 표시를 끈다 (화면의 확인과 같다). 씬을 안 적으면 프리셋 전체. 한 번도 안 뽑은 씬은 그대로.
 * - `{ "action": "setCover", "preset": "이름", "covers": { "90": "90_3", "96": "96_3.webp" } }`
 *   씬의 대표(맨 앞) 그림을 바꾼다 — 고른 그림만 즐겨찾기로 두고 그 씬의 다른 즐겨찾기는 끈다.
 * - `{ "action": "keepCover", "preset": "이름", "enabled": true }` 프리셋 기본값 — 다시 뽑아도 대표 유지.
 *   `enabled` 없이 `scenes`·`range`(없으면 전체)를 주면 그 씬들의 지금 대표를 바로 고정한다.
 * - copyScenes · pushBackToOrigin — custom/scene-copy 참고.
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
  if (body.action === 'clearChanged') {
    clearChanged(body, event)
    return true
  }
  if (body.action === 'setCover') {
    setCover(body, event)
    return true
  }
  if (body.action === 'keepCover') {
    keepCover(body, event)
    return true
  }
  if (body.action === 'clearFavorites') {
    clearFavorites(body, event)
    return true
  }
  if (body.action === 'copyScenes') {
    copyScenes(body, event)
    return true
  }
  if (body.action === 'pushBackToOrigin') {
    pushBackToOrigin(body, event)
    return true
  }
  return false
}

/** "101-250" → [101, 250] (한쪽만 있으면 그쪽 끝까지) */
function parseRange(raw: unknown): [number, number] | null {
  if (typeof raw !== 'string') return null
  const m = /^\s*(\d*)\s*[-~]\s*(\d*)\s*$/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
  if (!m) return null
  const lo = m[1] ? Number(m[1]) : 0
  const hi = m[2] === undefined ? lo : m[2] ? Number(m[2]) : Infinity
  return lo <= hi ? [lo, hi] : [hi, lo]
}

function keepCover(body: Body, event: WatchRequestEvent): void {
  const preset = findPreset(body, event.errors)
  if (!preset) return
  if (typeof body.enabled === 'boolean') {
    setPresetKeepCover(preset.id, body.enabled)
    event.keepCover = { preset: preset.name, enabled: body.enabled }
    return
  }
  const missing: string[] = []
  const chosen = chooseScenes(preset.id, body, event, missing)
  for (const name of missing) event.errors.push(t('ui.customRequestSceneNotFoundValue', name))
  if (!chosen) return
  if (body.pin === false) {
    const unpinned = new Set(unpinSceneCovers(chosen.map((s) => s.id)))
    event.keepCover = {
      preset: preset.name,
      unpinned: chosen.filter((s) => unpinned.has(s.id)).map((s) => s.name)
    }
    return
  }
  const pinned = new Set(pinCovers(chosen.map((s) => s.id)))
  event.keepCover = {
    preset: preset.name,
    pinned: chosen.filter((s) => pinned.has(s.id)).map((s) => s.name)
  }
}

/**
 * 즐겨찾기 끄기 + 대표 고정 풀기 → 가장 최근 그림이 대표.
 * `{ "action": "clearFavorites", "preset": "이름" | "presets": [...], "scenes": [...] | "range": "..." }`
 * (scenes·range가 없으면 프리셋 전체). 그림·검열 칠은 그대로.
 */
function clearFavorites(body: Body, event: WatchRequestEvent): void {
  const names =
    Array.isArray(body.presets) && body.presets.length > 0
      ? body.presets.filter((n): n is string => typeof n === 'string')
      : [body.preset]
  const out: NonNullable<WatchRequestEvent['unfavorited']> = []
  const db = getDb()
  const off = db.prepare('UPDATE images SET favorite = 0 WHERE scene_id = ? AND favorite = 1')
  for (const name of names) {
    const preset = findPreset({ ...body, preset: name }, event.errors)
    if (!preset) continue
    const missing: string[] = []
    const chosen = chooseScenes(preset.id, body, event, missing)
    for (const m of missing) event.errors.push(t('ui.customRequestSceneNotFoundValue', m))
    if (!chosen) continue
    let images = 0
    const touched = new Set<number>()
    db.transaction(() => {
      for (const s of chosen) {
        const n = off.run(s.id).changes
        if (n > 0) touched.add(s.id)
        images += n
      }
    })()
    const unpinned = unpinSceneCovers(chosen.map((s) => s.id))
    for (const id of unpinned) touched.add(id)
    out.push({
      preset: preset.name,
      scenes: chosen.filter((s) => touched.has(s.id)).map((s) => s.name),
      images,
      unpinned: unpinned.length
    })
  }
  event.unfavorited = out
}

/** scenes 목록이나 range로 고른 씬 (둘 다 없으면 전체). range가 틀리면 null */
function chooseScenes(
  presetId: number,
  body: Body,
  event: WatchRequestEvent,
  missing: string[] = []
): ReturnType<typeof listScenes> | null {
  const all = listScenes(presetId)
  if (Array.isArray(body.scenes) && body.scenes.length > 0) {
    const names = body.scenes
      .filter((n): n is string | number => typeof n === 'string' || typeof n === 'number')
      .map((n) => exact(String(n)))
    for (const name of names) if (!all.some((s) => exact(s.name) === name)) missing.push(name)
    return all.filter((s) => names.includes(exact(s.name)))
  }
  if (body.range !== undefined) {
    const range = parseRange(body.range)
    if (!range) {
      event.errors.push(t('ui.customContactSheetBadRangeValue', String(body.range)))
      return null
    }
    return all.filter((s) => {
      const key = sceneNumberKey(s.name)
      return !!key && key[0] >= range[0] && key[0] <= range[1]
    })
  }
  return all
}

function clearChanged(body: Body, event: WatchRequestEvent): void {
  const preset = findPreset(body, event.errors)
  if (!preset) return
  const all = listScenes(preset.id)
  const missing: string[] = []
  let chosen = all
  if (Array.isArray(body.scenes) && body.scenes.length > 0) {
    const names = body.scenes
      .filter((n): n is string | number => typeof n === 'string' || typeof n === 'number')
      .map((n) => exact(String(n)))
    chosen = all.filter((s) => names.includes(exact(s.name)))
    for (const name of names) if (!all.some((s) => exact(s.name) === name)) missing.push(name)
  } else if (body.range !== undefined) {
    const range = parseRange(body.range)
    if (!range) {
      event.errors.push(t('ui.customContactSheetBadRangeValue', String(body.range)))
      return
    }
    chosen = all.filter((s) => {
      const key = sceneNumberKey(s.name)
      return !!key && key[0] >= range[0] && key[0] <= range[1]
    })
  }
  for (const name of missing) event.errors.push(t('ui.customRequestSceneNotFoundValue', name))
  const pending = chosen.filter((s) => s.pending)
  // 한 번도 안 뽑은 씬은 표시를 끄지 않는다 — 끄면 새 씬이 미생성 목록에서 사라진다
  const generated = pending.filter((s) => s.imageCount > 0)
  clearScenesPending(generated.map((s) => s.id))
  event.cleared = {
    preset: preset.name,
    scenes: generated.map((s) => s.name),
    notGenerated: pending.filter((s) => s.imageCount === 0).map((s) => s.name),
    missing
  }
}

const stem = (file: string): string => {
  const name = basename(file.replace(/\\/g, '/'))
  return name.slice(0, name.length - extname(name).length)
}

function setCover(body: Body, event: WatchRequestEvent): void {
  const preset = findPreset(body, event.errors)
  const raw = body.covers
  const pairs =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.entries(raw as Body).filter(
          (p): p is [string, string] => typeof p[1] === 'string' && p[1].trim() !== ''
        )
      : []
  if (pairs.length === 0) event.errors.push(t('ui.customRequestNoScenes'))
  if (!preset || pairs.length === 0) return
  const db = getDb()
  const rows = sceneRows(preset.id)
  const set: { scene: string; file: string }[] = []
  const missing: string[] = []
  const images = db.prepare('SELECT id, file_path FROM images WHERE scene_id = ?')
  for (const [sceneName, fileName] of pairs) {
    const found = rows.filter((r) => exact(r.name) === exact(sceneName))
    if (found.length === 0) {
      missing.push(sceneName)
      event.errors.push(t('ui.customRequestSceneNotFoundValue', sceneName))
      continue
    }
    if (found.length > 1) {
      event.errors.push(t('ui.customRequestSceneAmbiguousValue', sceneName))
      continue
    }
    const want = fileName.normalize('NFC').trim().toLowerCase()
    const list = images.all(found[0].id) as { id: number; file_path: string }[]
    const image = list.find((i) => {
      const name = basename(i.file_path.replace(/\\/g, '/')).normalize('NFC').toLowerCase()
      return name === want || stem(name) === want
    })
    if (!image) {
      missing.push(`${sceneName}: ${fileName}`)
      event.errors.push(t('ui.customRequestCoverNotFoundValue', sceneName, fileName))
      continue
    }
    // 대표 고정 — 그 씬에 새 그림이 생기면 풀린다 (계속 두려면 keepCover)
    pinSceneCover(found[0].id, image.id)
    set.push({ scene: found[0].name, file: basename(image.file_path.replace(/\\/g, '/')) })
  }
  event.covers = { preset: preset.name, set, missing }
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
