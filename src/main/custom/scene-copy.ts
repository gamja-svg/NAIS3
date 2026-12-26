import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { basename, extname, join } from 'path'
import type { ScenePreset, WatchRequestEvent } from '../../shared/types'
import { getDb } from '../db'
import { t } from '../i18n'
import { isMemoryPath, sceneDir } from '../images/storage'
import {
  copySceneExtras,
  createPreset,
  getSceneImg2Img,
  getSceneOrigin,
  listPresets,
  pinSceneCover,
  sceneCoverByName,
  sceneCoverId,
  setSceneImg2Img,
  setSceneOrigin
} from '../scenes/repo'
import { copyCensorRecord } from './censor'
import { isSceneNegativeOff, setSceneNegativeOff } from './fragment-negatives'
import { isPathSource } from './scene-i2i'

/**
 * [custom] 씬 복사·되돌리기 (요청 파일과 MCP가 같이 쓴다).
 *
 * - `{ "action": "copyScenes", "to": "프리셋", "items": [{ "preset": "이름", "scenes": ["154", ...] }],
 *      "images": "all" | "cover" | "latest", "name": "{presetShort}_{scene}" }`
 *   씬을 그림째 다른 프리셋에 복사한다. 원본은 그대로. to 프리셋이 없으면 만든다.
 *   복사되는 것: 프롬프트·네거티브·크기·메모·투명·레퍼런스 끔·네거 짝 끔·i2i·인물 칸·미생성 표시,
 *   그림 파일(새 씬 폴더로 파일째 복사)과 만든 시각·즐겨찾기, 검열 칠 기록(확인 전 자동칠 포함).
 *   복사본 씬에는 원래 자리(origin)가 남는다. 같은 이름 씬이 이미 있으면 건너뛴다 (두 번 돌려도 겹치지 않게).
 * - `{ "action": "pushBackToOrigin", "preset": "복사본 프리셋", "scenes": [...], "setCover": true }`
 *   복사본 씬의 대표 그림(검열 칠 기록 포함)을 원래 씬 그림 목록에 넣는다. setCover면 그 씬 대표로.
 *   원래 씬의 다른 그림은 지우지 않는다. 같은 그림을 다시 보내면 새로 넣지 않고 그 파일을 고쳐 쓴다.
 */

type Body = Record<string, unknown>
const norm = (s: string): string => s.normalize('NFC').trim().toLowerCase()
const exact = (s: string): string => s.normalize('NFC').trim()
const safe = (s: string): string => s.replace(/[/\\:*?"<>|]/g, '_').trim()

export const DEFAULT_COPY_NAME = '{presetShort}_{scene}'

function presetByName(name: string, presets: ScenePreset[]): ScenePreset | undefined {
  return (
    presets.find((p) => p.name.trim() === name) ?? presets.find((p) => norm(p.name) === norm(name))
  )
}

/** 프리셋 이름의 앞 꼭지를 뗀 것 — `주루마블_한서진_N1_1` → `한서진_N1_1` (꼭지가 하나면 그대로) */
export function presetShort(name: string): string {
  const parts = name.trim().split('_')
  return parts.length > 1 ? parts.slice(1).join('_') : name.trim()
}

/** 복사본 씬 이름 — {preset}·{presetShort}·{scene} */
export function copyName(template: string, preset: string, scene: string): string {
  return template
    .replace(/\{presetShort\}/g, presetShort(preset))
    .replace(/\{preset\}/g, preset.trim())
    .replace(/\{scene\}/g, scene)
    .trim()
}

interface SceneRow {
  id: number
  name: string
  prompt: string
  negative_prompt: string
  width: number
  height: number
}

interface ImageRow {
  id: number
  file_path: string
  favorite: number
}

/** images 표에서 그대로 옮길 칸 (id·경로·씬은 새로 정한다) */
function imageColumns(): string[] {
  return (getDb().prepare('PRAGMA table_info(images)').all() as { name: string }[])
    .map((c) => c.name)
    .filter((c) => !['id', 'file_path', 'scene_id'].includes(c))
}

/** 씬 폴더에 새 파일로만 쓴다 — 씬 이름, 씬 이름_2, _3 ... (있는 파일은 덮어쓰지 않는다) */
function writeNew(dir: string, stem: string, ext: string, data: Buffer | string): string {
  mkdirSync(dir, { recursive: true })
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? `${stem}${ext}` : `${stem}_${n}${ext}`)
    if (existsSync(path)) continue
    if (typeof data === 'string')
      copyFileSync(data, path, 1) // COPYFILE_EXCL
    else writeFileSync(path, data, { flag: 'wx' })
    return path
  }
}

/** 그림 행 하나를 파일째 다른 씬으로 복사한다. 파일이 없으면 null */
function copyImage(
  image: ImageRow,
  scene: { id: number; name: string; preset: string },
  columns: string[]
): { id: number; filePath: string } | null {
  if (isMemoryPath(image.file_path) || !existsSync(image.file_path)) return null
  const ext = extname(image.file_path) || '.png'
  const dir = sceneDir(scene.preset, scene.name, scene.id)
  const filePath = writeNew(dir, safe(scene.name) || `씬-${scene.id}`, ext, image.file_path)
  const list = columns.join(', ')
  const row = getDb()
    .prepare(
      `INSERT INTO images (file_path, scene_id, ${list})
       SELECT ?, ?, ${list} FROM images WHERE id = ? RETURNING id`
    )
    .get(filePath, scene.id, image.id) as { id: number }
  return { id: Number(row.id), filePath }
}

function parseItems(raw: unknown): { preset: string; scenes: string[] }[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((i): i is Body => !!i && typeof i === 'object' && !Array.isArray(i))
    .map((i) => ({
      preset: typeof i.preset === 'string' ? i.preset.trim() : '',
      scenes: (Array.isArray(i.scenes) ? i.scenes : [])
        .filter((n): n is string | number => typeof n === 'string' || typeof n === 'number')
        .map((n) => exact(String(n)))
        .filter(Boolean)
    }))
    .filter((i) => i.preset && i.scenes.length > 0)
}

export function copyScenes(body: Body, event: WatchRequestEvent): void {
  const to = typeof body.to === 'string' ? body.to.trim() : ''
  const items = parseItems(body.items)
  if (!to) event.errors.push(t('ui.customRequestNoPreset'))
  if (items.length === 0) event.errors.push(t('ui.customRequestNoScenes'))
  if (!to || items.length === 0) return
  const mode = body.images === 'cover' || body.images === 'latest' ? body.images : 'all'
  const template =
    typeof body.name === 'string' && body.name.includes('{scene}') ? body.name : DEFAULT_COPY_NAME

  const db = getDb()
  const presets = listPresets()
  // 원래 씬부터 다 찾는다 — 하나도 못 찾으면 빈 프리셋을 만들지 않게
  const missing: string[] = []
  const picked: { preset: ScenePreset; scene: SceneRow }[] = []
  const seen = new Set<number>()
  for (const item of items) {
    const preset = presetByName(item.preset, presets)
    if (!preset) {
      event.errors.push(t('ui.customRequestPresetNotFoundValue', item.preset))
      missing.push(...item.scenes.map((s) => `${item.preset} ${s}`))
      continue
    }
    const rows = db
      .prepare(
        'SELECT id, name, prompt, negative_prompt, width, height FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id'
      )
      .all(preset.id) as SceneRow[]
    for (const name of item.scenes) {
      const found = rows.filter((r) => exact(r.name) === name)
      if (found.length === 0) {
        missing.push(`${preset.name} ${name}`)
        event.errors.push(t('ui.customRequestSceneNotFoundValue', `${preset.name} ${name}`))
      } else if (found.length > 1)
        event.errors.push(t('ui.customRequestSceneAmbiguousValue', `${preset.name} ${name}`))
      else if (!seen.has(found[0].id)) {
        seen.add(found[0].id)
        picked.push({ preset, scene: found[0] })
      }
    }
  }
  let target = presetByName(to, presets)
  let created = false
  if (!target && picked.length > 0) {
    target = { id: createPreset(to), name: to } as ScenePreset
    created = true
  }
  const copied: NonNullable<WatchRequestEvent['copied']>['scenes'] = []
  const exists: string[] = []
  let images = 0
  let missingFiles = 0
  if (target) {
    const targetId = target.id
    const targetName = target.name
    const taken = new Set(
      (
        db.prepare('SELECT name FROM gen_scenes WHERE preset_id = ?').all(targetId) as {
          name: string
        }[]
      ).map((r) => exact(r.name))
    )
    const max = db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM gen_scenes WHERE preset_id = ?')
      .get(targetId) as { m: number }
    let order = max.m
    const columns = imageColumns()
    // 같은 묶음 안에서 i2i가 다른 씬을 가리키면 그 씬의 새 이름으로 바꾼다
    const renamed = new Map<string, string>()
    for (const { preset, scene } of picked)
      renamed.set(
        `${preset.id}\u0000${exact(scene.name)}`,
        copyName(template, preset.name, scene.name)
      )
    for (const { preset, scene } of picked) {
      const name = renamed.get(`${preset.id}\u0000${exact(scene.name)}`) as string
      if (taken.has(exact(name))) {
        exists.push(name)
        continue
      }
      taken.add(exact(name))
      const newId = Number(
        db
          .prepare(
            'INSERT INTO gen_scenes (preset_id, name, prompt, negative_prompt, width, height, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)'
          )
          .run(
            targetId,
            name,
            scene.prompt,
            scene.negative_prompt,
            scene.width,
            scene.height,
            ++order
          ).lastInsertRowid
      )
      copySceneExtras(scene.id, newId)
      if (isSceneNegativeOff(scene.id)) setSceneNegativeOff(newId, true)
      setSceneOrigin(newId, { preset: preset.name, scene: scene.name, sourceId: scene.id })
      // i2i 원본이 씬 이름이면 다른 프리셋에서는 다른 씬을 가리키게 된다 — 이름이나 그림 경로로 고친다
      const i2i = getSceneImg2Img(newId)
      if (i2i && !isPathSource(i2i.source)) {
        const inBatch = renamed.get(`${preset.id}\u0000${exact(i2i.source)}`)
        const cover = inBatch ? null : sceneCoverByName(preset.id, i2i.source)
        if (inBatch) setSceneImg2Img(newId, { ...i2i, source: inBatch })
        else if (cover?.file) setSceneImg2Img(newId, { ...i2i, source: cover.file })
      }
      const all = db
        .prepare('SELECT id, file_path, favorite FROM images WHERE scene_id = ? ORDER BY id ASC')
        .all(scene.id) as ImageRow[]
      const coverId = sceneCoverId(scene.id)
      const chosen =
        mode === 'all'
          ? all
          : mode === 'latest'
            ? all.slice(-1)
            : all.filter((i) => i.id === coverId)
      const paths = new Map<string, string>()
      const pairs: { from: ImageRow; to: { id: number; filePath: string } }[] = []
      db.transaction(() => {
        for (const image of chosen) {
          const copy = copyImage(image, { id: newId, name, preset: targetName }, columns)
          if (!copy) {
            missingFiles++
            continue
          }
          paths.set(image.file_path, copy.filePath)
          pairs.push({ from: image, to: copy })
        }
        for (const { from, to: copy } of pairs)
          copyCensorRecord({ id: from.id, filePath: from.file_path }, copy, paths)
        // 원래 씬의 대표가 최신 그림이 아니면 복사본에서도 그 그림을 대표로 (고정 종류도 그대로)
        const pin = db
          .prepare('SELECT sticky FROM custom_scene_cover WHERE scene_id = ?')
          .get(scene.id) as { sticky: number } | undefined
        const coverPair = pairs.find((p) => p.from.id === coverId)
        if (pin && coverPair) pinSceneCover(newId, coverPair.to.id, pin.sticky === 1)
      })()
      images += pairs.length
      copied.push({
        from: { preset: preset.name, scene: scene.name },
        to: name,
        images: pairs.length
      })
    }
  }
  event.copied = {
    to: target?.name ?? to,
    toPresetId: target?.id ?? 0,
    created,
    images: mode,
    scenes: copied,
    imageCount: images,
    missing,
    exists,
    ...(missingFiles > 0 ? { missingFiles } : {})
  }
}

// ── 되돌리기 ─────────────────────────────────────────────

let pushReady: object | null = null
/** 되돌린 그림 짝 — 복사본 그림 id → 원래 씬에 넣은 그림 id (다시 보내면 고쳐 쓰게) */
function pushDb(): ReturnType<typeof getDb> {
  const db = getDb()
  if (pushReady !== db) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS custom_pushed_back (
         copy_image_id INTEGER PRIMARY KEY,
         copy_path TEXT NOT NULL,
         origin_image_id INTEGER NOT NULL,
         origin_path TEXT NOT NULL
       )`
    )
    pushReady = db
  }
  return db
}

/** 원래 씬 — id가 살아 있고 이름이 같으면 그 씬, 아니면 이름으로 찾는다 */
function originScene(origin: {
  preset: string
  scene: string
  sourceId: number | null
}): { id: number; name: string; preset: string } | null {
  const db = getDb()
  if (origin.sourceId != null) {
    const r = db
      .prepare(
        'SELECT s.id, s.name, p.name AS preset FROM gen_scenes s JOIN scene_presets p ON p.id = s.preset_id WHERE s.id = ?'
      )
      .get(origin.sourceId) as { id: number; name: string; preset: string } | undefined
    if (r && exact(r.name) === exact(origin.scene) && norm(r.preset) === norm(origin.preset))
      return r
  }
  const preset = presetByName(origin.preset, listPresets())
  if (!preset) return null
  const found = (
    db
      .prepare('SELECT id, name FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id')
      .all(preset.id) as { id: number; name: string }[]
  ).filter((r) => exact(r.name) === exact(origin.scene))
  return found.length === 1 ? { ...found[0], preset: preset.name } : null
}

export function pushBackToOrigin(body: Body, event: WatchRequestEvent): void {
  const name = typeof body.preset === 'string' ? body.preset.trim() : ''
  if (!name) {
    event.errors.push(t('ui.customRequestNoPreset'))
    return
  }
  const preset = presetByName(name, listPresets())
  if (!preset) {
    event.errors.push(t('ui.customRequestPresetNotFoundValue', name))
    return
  }
  const db = pushDb()
  const rows = db
    .prepare('SELECT id, name FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id')
    .all(preset.id) as { id: number; name: string }[]
  const names = (Array.isArray(body.scenes) ? body.scenes : [])
    .filter((n): n is string | number => typeof n === 'string' || typeof n === 'number')
    .map((n) => exact(String(n)))
    .filter(Boolean)
  // 씬을 안 적으면 원래 자리가 있는 씬 전부
  const chosen =
    names.length > 0
      ? names.flatMap((n) => {
          const found = rows.filter((r) => exact(r.name) === n)
          if (found.length === 0) event.errors.push(t('ui.customRequestSceneNotFoundValue', n))
          else if (found.length > 1) event.errors.push(t('ui.customRequestSceneAmbiguousValue', n))
          return found.length === 1 ? found : []
        })
      : rows.filter((r) => getSceneOrigin(r.id))
  const setCover = body.setCover !== false
  const columns = imageColumns()
  const done: NonNullable<WatchRequestEvent['pushedBack']>['scenes'] = []
  const noOrigin: string[] = []
  const lost: string[] = []
  const noImage: string[] = []
  const imageById = db.prepare('SELECT id, file_path, favorite FROM images WHERE id = ?')
  const coverOf = {
    get: (sceneId: number): ImageRow | undefined => {
      const id = sceneCoverId(sceneId)
      return id == null ? undefined : (imageById.get(id) as ImageRow | undefined)
    }
  }
  for (const row of chosen) {
    const origin = getSceneOrigin(row.id)
    if (!origin) {
      noOrigin.push(row.name)
      continue
    }
    const target = originScene(origin)
    if (!target) {
      lost.push(row.name)
      event.errors.push(t('ui.customRequestSceneNotFoundValue', `${origin.preset} ${origin.scene}`))
      continue
    }
    const cover = coverOf.get(row.id) as ImageRow | undefined
    if (!cover || isMemoryPath(cover.file_path) || !existsSync(cover.file_path)) {
      noImage.push(row.name)
      continue
    }
    // 전에 보낸 그림이면 그 파일만 고쳐 쓴다
    const prev = db
      .prepare('SELECT * FROM custom_pushed_back WHERE copy_image_id = ?')
      .get(cover.id) as
      { copy_path: string; origin_image_id: number; origin_path: string } | undefined
    const prevAlive =
      prev &&
      prev.copy_path === cover.file_path &&
      (
        db
          .prepare('SELECT file_path, scene_id FROM images WHERE id = ?')
          .get(prev.origin_image_id) as { file_path: string; scene_id: number | null } | undefined
      )?.file_path === prev.origin_path &&
      existsSync(prev.origin_path)
    let placed: { id: number; filePath: string }
    let updated = false
    if (prev && prevAlive) {
      const bytes = readFileSync(cover.file_path)
      writeFileSync(prev.origin_path, bytes)
      db.prepare(
        'UPDATE images SET thumbnail = (SELECT thumbnail FROM images WHERE id = ?), scene_id = ? WHERE id = ?'
      ).run(cover.id, target.id, prev.origin_image_id)
      placed = { id: prev.origin_image_id, filePath: prev.origin_path }
      updated = true
    } else {
      const copy = copyImage(cover, target, columns)
      if (!copy) {
        noImage.push(row.name)
        continue
      }
      placed = copy
    }
    db.transaction(() => {
      copyCensorRecord({ id: cover.id, filePath: cover.file_path }, placed)
      // 대표 고정 — 원래 씬에 새 그림이 생기면 풀린다 (계속 두려면 keepCover)
      if (setCover) pinSceneCover(target.id, placed.id)
      db.prepare(
        `INSERT OR REPLACE INTO custom_pushed_back (copy_image_id, copy_path, origin_image_id, origin_path)
         VALUES (?, ?, ?, ?)`
      ).run(cover.id, cover.file_path, placed.id, placed.filePath)
    })()
    done.push({
      scene: row.name,
      origin: { preset: target.preset, scene: target.name },
      file: basename(placed.filePath),
      cover: setCover,
      updated
    })
  }
  event.pushedBack = { preset: preset.name, scenes: done, noOrigin, lost, noImage }
}
