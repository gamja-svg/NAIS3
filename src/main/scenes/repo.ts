import { placeScenesByNumber, sortScenesByNumber } from '../../shared/custom-scene-order'
import { setSceneNegativeOff } from '../custom/fragment-negatives'
import { BrowserWindow } from 'electron'
import { showOpenDialog, showSaveDialog } from '../dialogs'
import { readFileSync, unlinkSync, writeFileSync } from 'fs'
import { extname, isAbsolute, relative } from 'path'
import { writeZipFile } from '../zip-writer'
import { planSceneReservations } from '../../shared/scene-request'
import type { GenerationQueue } from '../queue/generation-queue'
import type {
  IpcInvokeMap,
  QueueItem,
  Scene,
  SceneImage,
  SceneCharacter,
  SceneImg2Img,
  SceneOrigin,
  ScenePreset,
  SceneReservation
} from '../../shared/types'
import { getDb } from '../db'
import { dropMemoryImage, isMemoryPath, libraryRoot, storedThumbnailUrl } from '../images/storage'
import { t } from '../i18n'
import { sceneEvents } from './events'
import { parseSceneImport, type ImportedScene } from './import-formats'

interface Row {
  id: number
  preset_id: number
  name: string
  prompt: string
  negative_prompt: string
  width: number
  height: number
  reserve_count: number
  reserve_json?: string | null
  pending?: number
  memo?: string | null
  transparent?: number | null
  refs_off?: number | null
  i2i?: string | null
  chars?: string | null
  origin?: string | null
}

/** 출연별 예약 내역 파싱 (키 '' = 사이드바) */
function parseReserves(raw: string | null): Record<string, number> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, number>
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && v > 0) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

/** 씬의 출연별 예약 내역 설정 — reserve_count(합계)도 함께 갱신 */
export function setSceneReserves(id: number, reserves: Record<string, number>): void {
  const clean: Record<string, number> = {}
  let total = 0
  for (const [k, v] of Object.entries(reserves)) {
    if (typeof v === 'number' && v > 0) {
      clean[k] = v
      total += v
    }
  }
  getDb()
    .prepare('UPDATE gen_scenes SET reserve_json = ?, reserve_count = ? WHERE id = ?')
    .run(total > 0 ? JSON.stringify(clean) : null, total, id)
}

function toScene(
  r: Row & {
    image_count: number
    thumb_id?: number | null
    thumb_created_at?: string | null
    thumb_size?: number | null
    thumb_path?: string | null
    has_favorite?: number
  }
): Scene {
  return {
    id: r.id,
    presetId: r.preset_id,
    name: r.name,
    prompt: r.prompt,
    negativePrompt: r.negative_prompt,
    width: r.width,
    height: r.height,
    reserveCount: r.reserve_count,
    reserves: parseReserves(r.reserve_json ?? null),
    thumbnailUrl: storedThumbnailUrl('image', r.thumb_id, r.thumb_created_at, r.thumb_size),
    thumbnailPath: r.thumb_path ?? '',
    imageCount: r.image_count,
    hasFavorite: r.has_favorite === 1,
    pending: r.pending === 1,
    ...(r.memo ? { memo: r.memo } : {}), // [custom] 씬 메모
    ...(r.transparent ? { transparent: true } : {}), // [custom] 씬별 투명 배경
    ...(r.refs_off ? { referencesOff: true } : {}), // [custom] 씬별 레퍼런스 끄기
    ...(r.i2i ? { img2img: i2iOf(JSON.parse(r.i2i)) } : {}), // [custom] 씬별 i2i
    ...(r.chars ? { characters: JSON.parse(r.chars) as SceneCharacter[] } : {}), // [custom] 씬별 인물
    ...(r.origin ? { origin: JSON.parse(r.origin) as SceneOrigin } : {}) // [custom] 복사본의 원래 자리
  }
}

// ── [custom] 변경 후 미생성 표시 ────────────────────────────
// 원본의 마이그레이션 번호와 겹치지 않도록 gen_scenes에 칸을 추가하지 않고 전용 표를 따로 둔다.
// changed_at = 씬 내용(프롬프트·네거티브·크기)이 마지막으로 실제로 달라진 시각, acked = 수동 확인 여부.
// base_prompt·base_negative = 미생성이 되기 직전(마지막으로 뽑았거나 확인한 때)의 내용 — 바뀐 태그 표시용.
const marksReady = new WeakSet<object>()
function marksDb(): ReturnType<typeof getDb> {
  const db = getDb()
  if (!marksReady.has(db)) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS custom_scene_marks (
         scene_id INTEGER PRIMARY KEY,
         changed_at TEXT NOT NULL DEFAULT (datetime('now')),
         acked INTEGER NOT NULL DEFAULT 0,
         base_prompt TEXT,
         base_negative TEXT
       )`
    )
    // 씬 메모(별명) — 카드·검수 화면에 이름과 함께 보인다. 파일 이름에는 쓰지 않는다
    db.exec(
      `CREATE TABLE IF NOT EXISTS custom_scene_memos (
         scene_id INTEGER PRIMARY KEY,
         memo TEXT NOT NULL
       )`
    )
    // 씬별 투명 배경 — 줄이 있으면 그 씬은 늘 투명 배경으로 뽑는다
    db.exec('CREATE TABLE IF NOT EXISTS custom_scene_transparent (scene_id INTEGER PRIMARY KEY)')
    // 씬별 레퍼런스 끄기 — 줄이 있으면 그 씬은 정밀 레퍼런스(캐릭레퍼)를 보내지 않는다
    db.exec('CREATE TABLE IF NOT EXISTS custom_scene_refs_off (scene_id INTEGER PRIMARY KEY)')
    // 씬별 i2i — 줄이 있으면 그 씬은 source 그림을 원본으로 i2i 생성
    db.exec(
      `CREATE TABLE IF NOT EXISTS custom_scene_i2i (
         scene_id INTEGER PRIMARY KEY,
         source TEXT NOT NULL,
         strength REAL NOT NULL,
         noise REAL NOT NULL,
         mask TEXT
       )`
    )
    // 씬별 캐릭터 프롬프트 — 줄이 있으면 그 씬은 이 인물들로 보낸다 (JSON 배열)
    db.exec(
      'CREATE TABLE IF NOT EXISTS custom_scene_chars (scene_id INTEGER PRIMARY KEY, chars TEXT NOT NULL)'
    )
    // 대표 그림 고정 — 대표는 '고정한 그림, 없으면 가장 최근 그림'이다 (즐겨찾기는 대표에 영향 없음).
    // sticky = 0: 그 씬에 새 그림이 생기면 풀린다 (setCover·되돌리기·옛 즐겨찾기 대표).
    // sticky = 1: 새로 뽑아도 남는다 (keepCover). 풀려면 clearFavorites나 keepCover pin:false.
    const coverTableExisted = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'custom_scene_cover'")
      .get()
    db.exec(
      `CREATE TABLE IF NOT EXISTS custom_scene_cover (
         scene_id INTEGER PRIMARY KEY,
         image_id INTEGER NOT NULL,
         sticky INTEGER NOT NULL DEFAULT 0
       )`
    )
    if (!coverTableExisted) {
      // 즐겨찾기로 대표를 정하던 때의 대표를 그대로 둔다 — 다음에 새 그림이 생기면 풀린다
      db.exec(
        `INSERT OR IGNORE INTO custom_scene_cover (scene_id, image_id, sticky)
         SELECT s.id, f.id, 0 FROM gen_scenes s
         JOIN images f ON f.id = (
           SELECT id FROM images WHERE scene_id = s.id ORDER BY favorite DESC, id DESC LIMIT 1
         )
         WHERE f.favorite = 1 AND f.id != (SELECT MAX(id) FROM images WHERE scene_id = s.id)`
      )
    }
    db.exec('CREATE TABLE IF NOT EXISTS custom_preset_keep_cover (preset_id INTEGER PRIMARY KEY)')
    // 복사본 씬의 원래 자리 — copyScenes가 남긴다 (preset·scene = 복사할 때의 이름, source_id = 원래 씬 id)
    db.exec(
      `CREATE TABLE IF NOT EXISTS custom_scene_origin (
         scene_id INTEGER PRIMARY KEY,
         preset TEXT NOT NULL,
         scene TEXT NOT NULL,
         source_id INTEGER
       )`
    )
    // 인페인트 마스크 칸이 없던 때 만든 표에 더한다
    const i2iCols = db.prepare('PRAGMA table_info(custom_scene_i2i)').all() as { name: string }[]
    if (!i2iCols.some((c) => c.name === 'mask'))
      db.exec('ALTER TABLE custom_scene_i2i ADD COLUMN mask TEXT')
    // 기준 칸이 없던 때 만든 표에 더한다
    const cols = db.prepare('PRAGMA table_info(custom_scene_marks)').all() as { name: string }[]
    for (const col of ['base_prompt', 'base_negative'])
      if (!cols.some((c) => c.name === col))
        db.exec(`ALTER TABLE custom_scene_marks ADD COLUMN ${col} TEXT`)
    marksReady.add(db)
  }
  return db
}

/** 미생성 판정 SQL — ref는 gen_scenes 행을 가리키는 별칭(또는 표 이름) */
function pendingSql(ref: string): string {
  return `(CASE
    WHEN COALESCE((SELECT acked FROM custom_scene_marks WHERE scene_id = ${ref}.id), 0) = 1 THEN 0
    WHEN NOT EXISTS (SELECT 1 FROM images WHERE scene_id = ${ref}.id) THEN 1
    WHEN EXISTS (
      SELECT 1 FROM custom_scene_marks m
      WHERE m.scene_id = ${ref}.id
        AND NOT EXISTS (SELECT 1 FROM images i WHERE i.scene_id = ${ref}.id AND i.created_at > m.changed_at)
    ) THEN 1
    ELSE 0
  END)`
}

/**
 * 씬 내용이 달라졌음을 기록한다. before = 바뀌기 직전 내용.
 * 미생성이 아니던 씬(뽑은 그림·확인이 지금 내용과 맞던 씬)이면 그 내용을 기준으로 남기고,
 * 이미 미생성이면 기준을 그대로 둔다 — 다시 뽑기 전까지 바뀐 태그가 모두 쌓여 보이게.
 * 한 번도 뽑지 않은 씬은 기준이 없다 (전부 새 태그).
 */
function markSceneChanged(id: number, before: { prompt: string; negative: string }): void {
  const db = marksDb()
  const state = db
    .prepare(`SELECT ${pendingSql('s')} AS pending FROM gen_scenes s WHERE s.id = ?`)
    .get(id) as { pending: number } | undefined
  const fresh = state?.pending === 0
  db.prepare(
    `INSERT INTO custom_scene_marks (scene_id, changed_at, acked, base_prompt, base_negative)
     VALUES (@id, datetime('now'), 0, @prompt, @negative)
     ON CONFLICT(scene_id) DO UPDATE SET
       changed_at = excluded.changed_at,
       acked = 0,
       base_prompt = CASE WHEN @fresh = 1 THEN excluded.base_prompt ELSE base_prompt END,
       base_negative = CASE WHEN @fresh = 1 THEN excluded.base_negative ELSE base_negative END`
  ).run({
    id,
    prompt: fresh ? before.prompt : null,
    negative: fresh ? before.negative : null,
    fresh: fresh ? 1 : 0
  })
}

/** [custom] 미생성인 씬의 기준 내용 (바뀐 태그 표시용). 미생성이 아니거나 기준이 없으면 null */
export function getSceneBase(id: number): { prompt: string; negativePrompt: string } | null {
  const row = marksDb()
    .prepare(
      `SELECT m.base_prompt AS prompt, m.base_negative AS negative, ${pendingSql('s')} AS pending
       FROM gen_scenes s JOIN custom_scene_marks m ON m.scene_id = s.id WHERE s.id = ?`
    )
    .get(id) as { prompt: string | null; negative: string | null; pending: number } | undefined
  if (!row || row.pending !== 1 || row.prompt === null) return null
  return { prompt: row.prompt, negativePrompt: row.negative ?? '' }
}

const MEMO_MAX = 200

/**
 * [custom] 씬 메모(별명) 저장 — 한 줄로 줄이고, 비우면 지운다. 내용 변경이 아니라 미생성 표시는 건드리지 않는다.
 * 메모가 실제로 바뀌었으면 true.
 */
export function setSceneMemo(id: number, memo: string): boolean {
  const text = memo.replace(/\s+/g, ' ').trim().slice(0, MEMO_MAX)
  const db = marksDb()
  const before = db.prepare('SELECT memo FROM custom_scene_memos WHERE scene_id = ?').get(id) as
    { memo: string } | undefined
  if ((before?.memo ?? '') === text) return false
  if (!text) db.prepare('DELETE FROM custom_scene_memos WHERE scene_id = ?').run(id)
  else
    db.prepare(
      `INSERT INTO custom_scene_memos (scene_id, memo) VALUES (?, ?)
       ON CONFLICT(scene_id) DO UPDATE SET memo = excluded.memo`
    ).run(id, text)
  return true
}

/**
 * [custom] 씬별 레퍼런스 끄기·켜기 — 끈 씬은 사이드바에서 켠 정밀 레퍼런스(와 출연의 레퍼런스)를 보내지 않는다.
 * 값이 실제로 바뀌었으면 true.
 */
export function setSceneReferencesOff(id: number, off: boolean): boolean {
  const db = marksDb()
  if (isSceneReferencesOff(id) === off) return false
  if (off) db.prepare('INSERT OR IGNORE INTO custom_scene_refs_off (scene_id) VALUES (?)').run(id)
  else db.prepare('DELETE FROM custom_scene_refs_off WHERE scene_id = ?').run(id)
  return true
}

export function isSceneReferencesOff(id: number): boolean {
  return (
    marksDb().prepare('SELECT 1 FROM custom_scene_refs_off WHERE scene_id = ?').get(id) !==
    undefined
  )
}

/** [custom] 씬별 i2i 설정을 JSON 한 칸으로 읽는 SQL */
function i2iSql(table: string): string {
  return `(SELECT json_object('source', source, 'strength', strength, 'noise', noise, 'mask', mask)
           FROM custom_scene_i2i WHERE scene_id = ${table}.id)`
}

/** [custom] 씬별 캐릭터 프롬프트를 JSON 한 칸으로 읽는 SQL */
/** [custom] 씬의 대표 그림 id — 고정한 그림(그 씬에 아직 있으면), 없으면 가장 최근 그림 */
function coverSql(sceneId: string): string {
  return `COALESCE(
    (SELECT c.image_id FROM custom_scene_cover c JOIN images ci ON ci.id = c.image_id AND ci.scene_id = c.scene_id
     WHERE c.scene_id = ${sceneId}),
    (SELECT MAX(id) FROM images WHERE scene_id = ${sceneId})
  )`
}

function originSql(table: string): string {
  return `(SELECT json_object('preset', preset, 'scene', scene) FROM custom_scene_origin WHERE scene_id = ${table}.id)`
}

function charsSql(table: string): string {
  return `(SELECT chars FROM custom_scene_chars WHERE scene_id = ${table}.id)`
}

/** [custom] DB에서 읽은 i2i 묶음 — 마스크가 없으면 칸을 뺀다 */
function i2iOf(raw: {
  source: string
  strength: number
  noise: number
  mask?: string | null
}): SceneImg2Img {
  return {
    source: raw.source,
    strength: raw.strength,
    noise: raw.noise,
    ...(raw.mask ? { mask: raw.mask } : {})
  }
}

/** [custom] 씬별 i2i 설정 (없으면 null) */
export function getSceneImg2Img(id: number): SceneImg2Img | null {
  const r = marksDb()
    .prepare('SELECT source, strength, noise, mask FROM custom_scene_i2i WHERE scene_id = ?')
    .get(id) as { source: string; strength: number; noise: number; mask: string | null } | undefined
  return r ? i2iOf(r) : null
}

// ── [custom] 대표 그림 고정 ───────────────────────────────

/** 씬의 지금 대표 그림 id (그림이 없으면 null) */
export function sceneCoverId(sceneId: number): number | null {
  const r = marksDb()
    .prepare(`SELECT ${coverSql('@sid')} AS id`)
    .get({ sid: sceneId }) as {
    id: number | null
  }
  return r.id ?? null
}

/** 씬 대표를 이 그림으로 고정한다. sticky면 새로 뽑아도 남는다 */
export function pinSceneCover(sceneId: number, imageId: number, sticky = false): void {
  marksDb()
    .prepare(
      `INSERT INTO custom_scene_cover (scene_id, image_id, sticky) VALUES (?, ?, ?)
       ON CONFLICT(scene_id) DO UPDATE SET image_id = excluded.image_id, sticky = excluded.sticky`
    )
    .run(sceneId, imageId, sticky ? 1 : 0)
}

/** 씬 대표 고정을 푼다 → 가장 최근 그림이 대표. 고정이 있던 씬 id를 돌려준다 */
export function unpinSceneCovers(sceneIds: number[]): number[] {
  const db = marksDb()
  const had = db.prepare('SELECT 1 FROM custom_scene_cover WHERE scene_id = ?')
  const del = db.prepare('DELETE FROM custom_scene_cover WHERE scene_id = ?')
  const out: number[] = []
  db.transaction(() => {
    for (const id of new Set(sceneIds)) {
      if (!had.get(id)) continue
      del.run(id)
      out.push(id)
    }
  })()
  return out
}

/**
 * 다시 뽑아도 대표 유지 — 지금 대표를 sticky로 고정한다. 그림이 없는 씬은 할 일 없음.
 * 새로 sticky가 된 씬 id를 돌려준다 (이미 sticky면 빠짐).
 */
export function pinCovers(sceneIds: number[]): number[] {
  const db = marksDb()
  const sticky = db.prepare('SELECT sticky FROM custom_scene_cover WHERE scene_id = ?')
  const out: number[] = []
  db.transaction(() => {
    for (const id of new Set(sceneIds)) {
      const cover = sceneCoverId(id)
      if (cover == null) continue
      const row = sticky.get(id) as { sticky: number } | undefined
      if (row?.sticky === 1 && cover === sceneCoverIdPinned(id)) continue
      pinSceneCover(id, cover, true)
      out.push(id)
    }
  })()
  return out
}

function sceneCoverIdPinned(sceneId: number): number | null {
  const r = marksDb()
    .prepare(
      `SELECT c.image_id AS id FROM custom_scene_cover c JOIN images i ON i.id = c.image_id AND i.scene_id = c.scene_id
       WHERE c.scene_id = ?`
    )
    .get(sceneId) as { id: number } | undefined
  return r?.id ?? null
}

/** 고정한 그림을 다른 그림으로 옮긴다 (검열본을 만들면 원본 대신 검열본이 대표로) */
export function moveCoverPin(fromImageId: number, toImageId: number): void {
  marksDb()
    .prepare('UPDATE custom_scene_cover SET image_id = ? WHERE image_id = ?')
    .run(toImageId, fromImageId)
}

/** 이 프리셋은 다시 뽑아도 대표를 유지한다 */
export function isPresetKeepCover(presetId: number): boolean {
  return (
    marksDb()
      .prepare('SELECT 1 FROM custom_preset_keep_cover WHERE preset_id = ?')
      .get(presetId) !== undefined
  )
}

/** 프리셋 기본값을 켜고 끈다. 지운 프리셋의 줄은 함께 치운다 */
export function setPresetKeepCover(presetId: number, on: boolean): void {
  const db = marksDb()
  db.prepare(
    'DELETE FROM custom_preset_keep_cover WHERE preset_id NOT IN (SELECT id FROM scene_presets)'
  ).run()
  if (on)
    db.prepare('INSERT OR IGNORE INTO custom_preset_keep_cover (preset_id) VALUES (?)').run(
      presetId
    )
  else db.prepare('DELETE FROM custom_preset_keep_cover WHERE preset_id = ?').run(presetId)
}

/**
 * 씬에 새로 뽑은 그림을 저장하기 직전 — 프리셋 기본값이 켜져 있으면 지금 대표를 sticky로 고정하고,
 * 아니면 sticky가 아닌 고정을 풀어 새 그림이 대표가 되게 한다.
 */
export function beforeSceneImageSave(scene: { id: number; presetId: number }): void {
  if (isPresetKeepCover(scene.presetId)) {
    pinCovers([scene.id])
    return
  }
  marksDb()
    .prepare('DELETE FROM custom_scene_cover WHERE scene_id = ? AND sticky = 0')
    .run(scene.id)
}

/** [custom] 복사본 씬에 원래 자리를 남긴다 */
export function setSceneOrigin(
  id: number,
  origin: { preset: string; scene: string; sourceId: number | null }
): void {
  marksDb()
    .prepare(
      `INSERT INTO custom_scene_origin (scene_id, preset, scene, source_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(scene_id) DO UPDATE SET preset = excluded.preset, scene = excluded.scene, source_id = excluded.source_id`
    )
    .run(id, origin.preset, origin.scene, origin.sourceId)
}

/** [custom] 복사본 씬의 원래 자리 (복사본이 아니면 null) */
export function getSceneOrigin(
  id: number
): { preset: string; scene: string; sourceId: number | null } | null {
  const r = marksDb()
    .prepare('SELECT preset, scene, source_id FROM custom_scene_origin WHERE scene_id = ?')
    .get(id) as { preset: string; scene: string; source_id: number | null } | undefined
  return r ? { preset: r.preset, scene: r.scene, sourceId: r.source_id } : null
}

/**
 * [custom] 씬의 딸린 칸(메모·투명·레퍼런스 끔·i2i·인물·미생성 표시)을 다른 씬으로 옮겨 적는다 — 씬 복사용.
 * 미생성 표시는 시각까지 그대로 옮긴다 (그림의 만든 시각도 그대로 옮기므로 미생성 여부가 같다).
 */
export function copySceneExtras(fromId: number, toId: number): void {
  const db = marksDb()
  db.transaction(() => {
    for (const table of [
      'custom_scene_memos',
      'custom_scene_transparent',
      'custom_scene_refs_off',
      'custom_scene_i2i',
      'custom_scene_chars',
      'custom_scene_marks'
    ]) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
        .map((c) => c.name)
        .filter((c) => c !== 'scene_id')
      const list = cols.join(', ')
      db.prepare(`DELETE FROM ${table} WHERE scene_id = ?`).run(toId)
      db.prepare(
        `INSERT INTO ${table} (scene_id${list ? `, ${list}` : ''})
         SELECT ?${list ? `, ${list}` : ''} FROM ${table} WHERE scene_id = ?`
      ).run(toId, fromId)
    }
  })()
}

/** [custom] 씬별 캐릭터 프롬프트 (없으면 빈 배열) */
export function getSceneCharacters(id: number): SceneCharacter[] {
  const r = marksDb().prepare('SELECT chars FROM custom_scene_chars WHERE scene_id = ?').get(id) as
    { chars: string } | undefined
  return r ? (JSON.parse(r.chars) as SceneCharacter[]) : []
}

/** [custom] 씬별 캐릭터 프롬프트 넣기([]면 끄기). 값이 실제로 바뀌었으면 true */
export function setSceneCharacters(id: number, chars: SceneCharacter[]): boolean {
  const db = marksDb()
  const next = JSON.stringify(chars)
  if (JSON.stringify(getSceneCharacters(id)) === next) return false
  if (chars.length === 0) db.prepare('DELETE FROM custom_scene_chars WHERE scene_id = ?').run(id)
  else
    db.prepare(
      `INSERT INTO custom_scene_chars (scene_id, chars) VALUES (?, ?)
       ON CONFLICT(scene_id) DO UPDATE SET chars = excluded.chars`
    ).run(id, next)
  return true
}

/** [custom] 씬별 i2i 켜기(설정)·끄기(null). 값이 실제로 바뀌었으면 true */
export function setSceneImg2Img(id: number, value: SceneImg2Img | null): boolean {
  const db = marksDb()
  const before = getSceneImg2Img(id)
  if (
    (before === null && value === null) ||
    (before &&
      value &&
      before.source === value.source &&
      before.strength === value.strength &&
      before.noise === value.noise &&
      (before.mask ?? null) === (value.mask ?? null))
  )
    return false
  if (value === null) db.prepare('DELETE FROM custom_scene_i2i WHERE scene_id = ?').run(id)
  else
    db.prepare(
      `INSERT INTO custom_scene_i2i (scene_id, source, strength, noise, mask) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scene_id) DO UPDATE SET source = excluded.source,
         strength = excluded.strength, noise = excluded.noise, mask = excluded.mask`
    ).run(id, value.source, value.strength, value.noise, value.mask ?? null)
  return true
}

/**
 * [custom] i2i 원본으로 쓸 씬의 대표 그림 — 같은 프리셋에서 이름이 같은 씬(앞 것)의 카드 대표 그림
 * (즐겨찾기 우선, 없으면 최신). 씬이 없으면 scene null, 그림이 없으면 file null.
 */
export function sceneCoverByName(
  presetId: number,
  name: string
): { sceneId: number; file: string | null } | null {
  const db = getDb()
  const want = name.normalize('NFC').trim()
  const scene = (
    db
      .prepare('SELECT id, name FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id')
      .all(presetId) as { id: number; name: string }[]
  ).find((s) => s.name.normalize('NFC').trim() === want)
  if (!scene) return null
  marksDb()
  const cover = db
    .prepare(`SELECT file_path FROM images WHERE id = ${coverSql('@sid')}`)
    .get({ sid: scene.id }) as { file_path: string } | undefined
  return { sceneId: scene.id, file: cover?.file_path ?? null }
}

/** [custom] 프리셋의 씬을 지금 순서대로 (id·이름만) */
function sceneOrder(presetId: number): { id: number; name: string }[] {
  return getDb()
    .prepare('SELECT id, name FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id')
    .all(presetId) as { id: number; name: string }[]
}

/** [custom] 프리셋의 씬을 번호순으로 정렬한다. 자리가 바뀐 씬 수를 돌려준다 */
export function sortPresetScenesByNumber(presetId: number): { scenes: number; moved: number } {
  const before = sceneOrder(presetId)
  const after = sortScenesByNumber(before)
  const moved = after.filter((id, i) => before[i].id !== id).length
  if (moved > 0) reorderScenes(after)
  return { scenes: before.length, moved }
}

/**
 * [custom] 씬별 투명 배경 켜기·끄기 — 켠 씬은 사이드바 설정과 상관없이 투명 배경으로 뽑는다 (V5 모델).
 * 값이 실제로 바뀌었으면 true.
 */
export function setSceneTransparent(id: number, on: boolean): boolean {
  const db = marksDb()
  if (isSceneTransparent(id) === on) return false
  if (on) db.prepare('INSERT OR IGNORE INTO custom_scene_transparent (scene_id) VALUES (?)').run(id)
  else db.prepare('DELETE FROM custom_scene_transparent WHERE scene_id = ?').run(id)
  return true
}

export function isSceneTransparent(id: number): boolean {
  return (
    marksDb().prepare('SELECT 1 FROM custom_scene_transparent WHERE scene_id = ?').get(id) !==
    undefined
  )
}

// [custom] 지운 씬의 메모·미생성 표시를 치운다 — 씬 번호(id)는 새 씬에 다시 쓰일 수 있다.
// 씬을 지우는 모든 길(하나·여럿·프리셋째·백업 복원)이 이 알림을 낸다.
sceneEvents.on('deleted', (ids: number[]) => {
  if (ids.length === 0) return
  const db = marksDb()
  const list = placeholders(ids.length)
  db.prepare(`DELETE FROM custom_scene_memos WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_transparent WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_refs_off WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_i2i WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_chars WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_marks WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_origin WHERE scene_id IN (${list})`).run(...ids)
  db.prepare(`DELETE FROM custom_scene_cover WHERE scene_id IN (${list})`).run(...ids)
})

/** '변경 후 미생성' 표시를 수동으로 끈다. 다음 내용 변경 때 다시 켜진다. */
export function clearScenePending(id: number): void {
  clearScenesPending([id])
}

/** [custom] 일괄 확인 — 여러 씬의 '변경 후 미생성' 표시를 한 번에 끈다 */
export function clearScenesPending(ids: number[]): void {
  const db = marksDb()
  const ack = db.prepare(
    `INSERT INTO custom_scene_marks (scene_id, acked) VALUES (?, 1)
     ON CONFLICT(scene_id) DO UPDATE SET acked = 1`
  )
  db.transaction(() => {
    for (const id of ids) ack.run(id)
  })()
}

// ── 프리셋 ──────────────────────────────────────────────
export function listPresets(): ScenePreset[] {
  const rows = getDb()
    .prepare(
      'SELECT id, name, default_width AS defaultWidth, default_height AS defaultHeight, character_ids FROM scene_presets ORDER BY sort_order, id'
    )
    .all() as (Omit<ScenePreset, 'characterIds'> & { character_ids: string | null })[]
  return rows.map(({ character_ids, ...r }) => {
    let characterIds: number[] | null = null
    try {
      characterIds = character_ids ? (JSON.parse(character_ids) as number[]) : null
    } catch {
      // 깨진 JSON은 바인드 없음으로
    }
    return { ...r, characterIds }
  })
}

/** 프리셋의 새 씬 기본 해상도 설정 */
export function setPresetDefaultResolution(id: number, width: number, height: number): void {
  getDb()
    .prepare('UPDATE scene_presets SET default_width = ?, default_height = ? WHERE id = ?')
    .run(width, height, id)
}

/** 프리셋 캐릭터 바인드 설정 (null = 해제) */
export function setPresetCharacters(id: number, characterIds: number[] | null): void {
  getDb()
    .prepare('UPDATE scene_presets SET character_ids = ? WHERE id = ?')
    .run(characterIds && characterIds.length > 0 ? JSON.stringify(characterIds) : null, id)
}

export function createPreset(name: string): number {
  const db = getDb()
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM scene_presets').get() as {
    m: number
  }
  return Number(
    db.prepare('INSERT INTO scene_presets (name, sort_order) VALUES (?, ?)').run(name, max.m + 1)
      .lastInsertRowid
  )
}

export function renamePreset(id: number, name: string): void {
  getDb().prepare('UPDATE scene_presets SET name = ? WHERE id = ?').run(name, id)
}

/** 프리셋 삭제 — 마지막 하나는 못 지움. 안의 씬도 함께 삭제(이미지는 scene_id만 끊김) */
export function deletePreset(id: number): void {
  const db = getDb()
  const count = (db.prepare('SELECT COUNT(*) AS c FROM scene_presets').get() as { c: number }).c
  if (count <= 1) return
  const scenes = db.prepare('SELECT id FROM gen_scenes WHERE preset_id = ?').all(id) as {
    id: number
  }[]
  db.transaction(() => {
    db.prepare('DELETE FROM gen_scenes WHERE preset_id = ?').run(id)
    db.prepare('DELETE FROM scene_presets WHERE id = ?').run(id)
  })()
  sceneEvents.emit(
    'deleted',
    scenes.map((scene) => scene.id)
  )
}

// ── 씬 ──────────────────────────────────────────────────
/** 프리셋별 목록 (썸네일은 씬당 1장만 조인 — 수만 장이어도 가벼움) */
export function listScenes(presetId: number): Scene[] {
  // 카드 썸네일: 즐겨찾기가 있으면 최상단(최신) 즐겨찾기, 없으면 최신 이미지 (NAIS2 방식)
  // The cover row is looked up once and joined. Because favorites sort first, the cover
  // is a favorite exactly when the scene has one, so it also answers has_favorite.
  const rows = marksDb()
    .prepare(
      `SELECT s.id, s.preset_id, s.name, s.prompt, s.negative_prompt, s.width, s.height, s.reserve_count, s.reserve_json,
              (SELECT COUNT(*) FROM images WHERE scene_id = s.id) AS image_count,
              ${pendingSql('s')} AS pending,
              (SELECT memo FROM custom_scene_memos WHERE scene_id = s.id) AS memo,
              (SELECT 1 FROM custom_scene_transparent WHERE scene_id = s.id) AS transparent,
              (SELECT 1 FROM custom_scene_refs_off WHERE scene_id = s.id) AS refs_off,
              ${i2iSql('s')} AS i2i,
              ${charsSql('s')} AS chars,
              ${originSql('s')} AS origin,
              cover.id AS thumb_id,
              cover.created_at AS thumb_created_at,
              length(cover.thumbnail) AS thumb_size,
              cover.file_path AS thumb_path,
              (EXISTS (SELECT 1 FROM custom_scene_cover WHERE scene_id = s.id AND sticky = 1)
               OR EXISTS (SELECT 1 FROM custom_preset_keep_cover WHERE preset_id = s.preset_id)) AS has_favorite
       FROM gen_scenes s
       LEFT JOIN images cover ON cover.id = ${coverSql('s.id')}
       WHERE s.preset_id = ? ORDER BY s.sort_order, s.id`
    )
    .all(presetId) as (Row & {
    image_count: number
    thumb_id: number | null
    thumb_created_at: string | null
    thumb_size: number | null
    thumb_path: string | null
    has_favorite: number
  })[]
  return rows.map(toScene)
}

/** 씬 프리셋 순서 변경 */
export function reorderPresets(ids: number[]): void {
  const db = getDb()
  const stmt = db.prepare('UPDATE scene_presets SET sort_order = ? WHERE id = ?')
  db.transaction(() => {
    ids.forEach((id, i) => stmt.run(i, id))
  })()
}

/** 씬 저장 폴더 계층용 프리셋 이름 */
export function getPresetName(id: number): string | null {
  const r = getDb().prepare('SELECT name FROM scene_presets WHERE id = ?').get(id) as
    { name: string } | undefined
  return r?.name ?? null
}

export function getScene(id: number): Scene | null {
  const r = marksDb()
    .prepare(
      `SELECT id, preset_id, name, prompt, negative_prompt, width, height, reserve_count, reserve_json,
              (SELECT COUNT(*) FROM images WHERE scene_id = ?) AS image_count,
              ${pendingSql('gen_scenes')} AS pending,
              (SELECT memo FROM custom_scene_memos WHERE scene_id = gen_scenes.id) AS memo,
              (SELECT 1 FROM custom_scene_transparent WHERE scene_id = gen_scenes.id) AS transparent,
              (SELECT 1 FROM custom_scene_refs_off WHERE scene_id = gen_scenes.id) AS refs_off,
              ${i2iSql('gen_scenes')} AS i2i,
              ${charsSql('gen_scenes')} AS chars,
              ${originSql('gen_scenes')} AS origin
       FROM gen_scenes WHERE id = ?`
    )
    .get(id, id) as (Row & { image_count: number }) | undefined
  return r ? toScene(r) : null
}

export function createScene(presetId: number, name: string): number {
  const db = getDb()
  const max = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM gen_scenes WHERE preset_id = ?')
    .get(presetId) as { m: number }
  // 프리셋 기본 해상도 적용 (미설정 시 832×1216)
  const preset = db
    .prepare('SELECT default_width AS w, default_height AS h FROM scene_presets WHERE id = ?')
    .get(presetId) as { w: number | null; h: number | null } | undefined
  return Number(
    db
      .prepare(
        'INSERT INTO gen_scenes (preset_id, name, width, height, sort_order) VALUES (?, ?, ?, ?, ?)'
      )
      .run(presetId, name, preset?.w ?? 832, preset?.h ?? 1216, max.m + 1).lastInsertRowid
  )
}

export function duplicateScene(id: number): number {
  const db = getDb()
  const s = db.prepare('SELECT * FROM gen_scenes WHERE id = ?').get(id) as Row | undefined
  if (!s) return 0
  const max = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM gen_scenes WHERE preset_id = ?')
    .get(s.preset_id) as { m: number }
  return Number(
    db
      .prepare(
        `INSERT INTO gen_scenes (preset_id, name, prompt, negative_prompt, width, height, sort_order, reserve_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(
        s.preset_id,
        t('ui.valueCopy', s.name),
        s.prompt,
        s.negative_prompt,
        s.width,
        s.height,
        max.m + 1
      ).lastInsertRowid
  )
}

const FIELDS: Record<string, string> = {
  name: 'name',
  prompt: 'prompt',
  negativePrompt: 'negative_prompt',
  width: 'width',
  height: 'height',
  reserveCount: 'reserve_count'
}

export function updateScene(id: number, patch: Record<string, unknown>): void {
  const sets: string[] = []
  const values: unknown[] = []
  for (const [key, col] of Object.entries(FIELDS)) {
    if (patch[key] === undefined) continue
    sets.push(`${col} = ?`)
    values.push(patch[key])
  }
  if (sets.length === 0) return
  // [custom] 내용이 실제로 달라졌을 때만 '변경 후 미생성' 시각을 찍는다 (이름·예약 수 변경은 제외)
  const contentKeys = ['prompt', 'negativePrompt', 'width', 'height'] as const
  if (contentKeys.some((k) => patch[k] !== undefined)) {
    const cur = getDb()
      .prepare('SELECT prompt, negative_prompt, width, height FROM gen_scenes WHERE id = ?')
      .get(id) as
      { prompt: string; negative_prompt: string; width: number; height: number } | undefined
    if (
      cur &&
      ((patch.prompt !== undefined && patch.prompt !== cur.prompt) ||
        (patch.negativePrompt !== undefined && patch.negativePrompt !== cur.negative_prompt) ||
        (patch.width !== undefined && patch.width !== cur.width) ||
        (patch.height !== undefined && patch.height !== cur.height))
    )
      markSceneChanged(id, { prompt: cur.prompt, negative: cur.negative_prompt })
  }
  sets.push(`updated_at = datetime('now')`)
  getDb()
    .prepare(`UPDATE gen_scenes SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values, id)
}

export function deleteScene(id: number): void {
  getDb().prepare('DELETE FROM gen_scenes WHERE id = ?').run(id)
  marksDb().prepare('DELETE FROM custom_scene_marks WHERE scene_id = ?').run(id) // [custom]
  sceneEvents.emit('deleted', [id])
}

export function reorderScenes(ids: number[]): void {
  const db = getDb()
  const stmt = db.prepare('UPDATE gen_scenes SET sort_order = ? WHERE id = ?')
  db.transaction(() => ids.forEach((id, i) => stmt.run(i, id)))()
}

/** 프리셋 내 전체 씬 예약 수를 count로 설정 (전체 취소 0 등) */
export function setReserveAll(presetId: number, count: number): void {
  // 절대값 설정은 전체 취소(0) 용도 — 출연 내역도 함께 초기화
  getDb()
    .prepare('UPDATE gen_scenes SET reserve_count = ?, reserve_json = NULL WHERE preset_id = ?')
    .run(count, presetId)
}

/** 예약된 씬을 큐 요청으로 펼친다 — DB는 바꾸지 않는다 (예약 전 Anlas 가드 확인에도 쓴다) */
export function planReservedScenes({
  casts,
  seedLocked
}: IpcInvokeMap['scenes:enqueueReserved']['req']): ReturnType<typeof planSceneReservations> {
  const rows = getDb()
    .prepare(
      `
    SELECT s.* FROM gen_scenes s
    JOIN scene_presets p ON p.id = s.preset_id
    WHERE s.reserve_count > 0
    ORDER BY p.sort_order, p.id, s.sort_order, s.id
  `
    )
    .all() as Row[]
  const scenes = rows.map((row) => toScene({ ...row, image_count: 0 }))
  return planSceneReservations(scenes, casts, seedLocked, () =>
    Math.floor(Math.random() * 4294967295)
  )
}

/** No asynchronous boundary may separate the reservation snapshot and queue commit. */
export function enqueueReservedScenes(
  queue: GenerationQueue,
  request: IpcInvokeMap['scenes:enqueueReserved']['req']
): string[] {
  const db = getDb()
  const { requests, reservations, remaining } = planReservedScenes(request)
  return queue.enqueueRequests(
    requests,
    db.transaction(() => {
      for (const [id, reserves] of remaining) setSceneReserves(id, reserves)
    }),
    reservations
  )
}

/** Add cancelled reservations back to their scenes; scenes deleted meanwhile are skipped. */
function restoreReservations(reservations: SceneReservation[]): boolean {
  const db = getDb()
  return db.transaction(() => {
    const byScene = new Map<number, Record<string, number>>()
    for (const { sceneId, castId } of reservations) {
      let reserves = byScene.get(sceneId)
      if (!reserves) {
        const row = db.prepare('SELECT reserve_json FROM gen_scenes WHERE id = ?').get(sceneId) as
          { reserve_json: string | null } | undefined
        if (!row) continue // Deleting a scene while generating must not recreate it.
        reserves = parseReserves(row.reserve_json)
        byScene.set(sceneId, reserves)
      }
      reserves[castId] = (reserves[castId] ?? 0) + 1
    }
    for (const [id, reserves] of byScene) setSceneReserves(id, reserves)
    return byScene.size > 0
  })()
}

/** Return only cancelled handoff items to their original scene/cast, preserving new reservations. */
export function bindSceneReservationRecovery(
  queue: GenerationQueue,
  onRestored: () => void
): () => void {
  const restore = (items: QueueItem[]): void => {
    const reservations = items.flatMap((item) => (item.reservation ? [item.reservation] : []))
    if (reservations.length === 0) return
    // The queue emits from inside cancel() and its run loop, so a DB error here must not escape.
    let restored: boolean
    try {
      restored = restoreReservations(reservations)
    } catch (error) {
      console.error('Failed to restore cancelled scene reservations:', error)
      return
    }
    if (restored) onRestored()
  }
  queue.on('cancelled', restore)
  const forget = (ids: number[]): void => queue.detachDeletedScenes(ids)
  sceneEvents.on('deleted', forget)
  return () => {
    queue.off('cancelled', restore)
    sceneEvents.off('deleted', forget)
  }
}

/** 모든 프리셋의 예약 총합 */
export function reservedTotal(): number {
  const row = getDb()
    .prepare('SELECT COALESCE(SUM(reserve_count), 0) AS t FROM gen_scenes')
    .get() as { t: number }
  return row.t
}

/** 프리셋 내 전체 씬 예약 수를 delta만큼 증감 (최소 0) */
export function adjustReserveAll(presetId: number, castId: string, delta: number): void {
  const db = getDb()
  const rows = db
    .prepare('SELECT id, reserve_json FROM gen_scenes WHERE preset_id = ?')
    .all(presetId) as { id: number; reserve_json: string | null }[]
  const tx = db.transaction(() => {
    for (const row of rows) {
      const reserves = parseReserves(row.reserve_json)
      reserves[castId] = Math.max(0, (reserves[castId] ?? 0) + delta)
      setSceneReserves(row.id, reserves)
    }
  })
  tx()
}

// ── 편집 모드 일괄 작업 ──────────────────────────────────
function placeholders(n: number): string {
  return Array(n).fill('?').join(',')
}

export function bulkMove(ids: number[], presetId: number): void {
  if (ids.length === 0) return
  getDb()
    .prepare(`UPDATE gen_scenes SET preset_id = ? WHERE id IN (${placeholders(ids.length)})`)
    .run(presetId, ...ids)
}

export function bulkDelete(ids: number[]): void {
  if (ids.length === 0) return
  getDb()
    .prepare(`DELETE FROM gen_scenes WHERE id IN (${placeholders(ids.length)})`)
    .run(...ids)
  sceneEvents.emit('deleted', ids)
}

export function bulkSetResolution(ids: number[], width: number, height: number): void {
  if (ids.length === 0) return
  getDb()
    .prepare(
      `UPDATE gen_scenes SET width = ?, height = ? WHERE id IN (${placeholders(ids.length)})`
    )
    .run(width, height, ...ids)
}

/** 선택 씬들의 해당 출연 예약을 delta만큼 증감 (최소 0) */
export function bulkAdjustReserve(ids: number[], castId: string, delta: number): void {
  if (ids.length === 0) return
  const db = getDb()
  const rows = db
    .prepare(`SELECT id, reserve_json FROM gen_scenes WHERE id IN (${placeholders(ids.length)})`)
    .all(...ids) as { id: number; reserve_json: string | null }[]
  db.transaction(() => {
    for (const row of rows) {
      const reserves = parseReserves(row.reserve_json)
      reserves[castId] = Math.max(0, (reserves[castId] ?? 0) + delta)
      setSceneReserves(row.id, reserves)
    }
  })()
}

export function bulkClearFavorites(ids: number[]): void {
  if (ids.length === 0) return
  getDb()
    .prepare(`UPDATE images SET favorite = 0 WHERE scene_id IN (${placeholders(ids.length)})`)
    .run(...ids)
}

/** 선택 씬들의 생성 이미지를 전부 삭제 (DB 행 + 파일). 대량이라 파일은 best-effort */
export function bulkClearImages(ids: number[]): number {
  if (ids.length === 0) return 0
  const db = getDb()
  const rows = db
    .prepare(`SELECT file_path FROM images WHERE scene_id IN (${placeholders(ids.length)})`)
    .all(...ids) as { file_path: string }[]
  db.prepare(`DELETE FROM images WHERE scene_id IN (${placeholders(ids.length)})`).run(...ids)
  for (const r of rows) {
    try {
      unlinkSync(r.file_path)
    } catch {
      // 파일이 이미 없으면 무시
    }
  }
  return rows.length
}

// ── 씬 상세 이미지 (페이지네이션) ────────────────────────
export function sceneImages(
  sceneId: number,
  limit: number,
  offset: number,
  favoritesOnly?: boolean
): { items: SceneImage[]; total: number } {
  const db = getDb()
  const fav = favoritesOnly ? ' AND favorite = 1' : ''
  const total = (
    db.prepare(`SELECT COUNT(*) AS c FROM images WHERE scene_id = ?${fav}`).get(sceneId) as {
      c: number
    }
  ).c
  const rows = db
    .prepare(
      `SELECT id, file_path, seed, favorite FROM images
       WHERE scene_id = ?${fav} ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(sceneId, limit, offset) as {
    id: number
    file_path: string
    seed: number | null
    favorite: number
  }[]
  return {
    total,
    items: rows.map((r) => ({
      id: r.id,
      filePath: r.file_path,
      seed: r.seed,
      favorite: r.favorite === 1
    }))
  }
}

/** 씬의 즐겨찾기 제외 전체 삭제 (파일 포함) — 반환: 삭제 수 (N5) */
export function deleteNonFavorites(sceneId: number): number {
  const db = getDb()
  const rows = db
    .prepare('SELECT id, file_path FROM images WHERE scene_id = ? AND favorite = 0')
    .all(sceneId) as { id: number; file_path: string }[]
  db.prepare('DELETE FROM images WHERE scene_id = ? AND favorite = 0').run(sceneId)
  for (const r of rows) {
    try {
      unlinkSync(r.file_path)
    } catch {
      // 무시
    }
  }
  return rows.length
}

export function setImageFavorite(id: number, favorite: boolean): void {
  getDb()
    .prepare('UPDATE images SET favorite = ? WHERE id = ?')
    .run(favorite ? 1 : 0, id)
}

/** 히스토리 전체 비우기 — 모든 이미지 레코드+원본 파일 삭제 (씬 이미지 포함) */
/** 앱 내부 라이브러리(자동 저장 OFF 보관소) 파일만 실제 삭제 — 유저 저장 폴더 파일은 보존 */
function unlinkIfInternal(filePath: string): void {
  const rel = relative(libraryRoot(), filePath)
  if (rel.startsWith('..') || isAbsolute(rel)) return // 저장 폴더 파일 → 보존
  try {
    unlinkSync(filePath)
  } catch {
    // 무시
  }
}

/** 히스토리 전체 비우기 — 기록만 삭제, 파일 보존 (내부 라이브러리 파일은 정리) */
export function clearAllImages(): number {
  const db = getDb()
  const rows = db.prepare('SELECT file_path FROM images').all() as { file_path: string }[]
  db.prepare('DELETE FROM images').run()
  for (const r of rows) unlinkIfInternal(r.file_path)
  return rows.length
}

/**
 * 이미지 삭제.
 * - deleteFile=true: 파일까지 삭제 (씬 상세의 명시적 삭제)
 * - deleteFile=false: 기록만 삭제, 파일 보존 (히스토리 삭제 — 내부 라이브러리 파일만 정리)
 */
export function deleteImage(id: number, deleteFile: boolean): void {
  const db = getDb()
  const r = db.prepare('SELECT file_path FROM images WHERE id = ?').get(id) as
    { file_path: string } | undefined
  db.prepare('DELETE FROM images WHERE id = ?').run(id)
  if (!r) return
  if (isMemoryPath(r.file_path)) {
    dropMemoryImage(r.file_path)
    return
  }
  if (deleteFile) {
    try {
      unlinkSync(r.file_path)
    } catch {
      // 무시
    }
  } else {
    unlinkIfInternal(r.file_path)
  }
}

// ── JSON / ZIP ──────────────────────────────────────────
export async function exportScenesJson(presetId: number): Promise<boolean> {
  const scenes = marksDb() // [custom] 메모 표가 있게
    .prepare(
      `SELECT name, prompt, negative_prompt, width, height,
              (SELECT memo FROM custom_scene_memos WHERE scene_id = gen_scenes.id) AS memo,
              (SELECT 1 FROM custom_scene_transparent WHERE scene_id = gen_scenes.id) AS transparent,
              (SELECT 1 FROM custom_scene_refs_off WHERE scene_id = gen_scenes.id) AS refs_off,
              ${i2iSql('gen_scenes')} AS i2i,
              ${charsSql('gen_scenes')} AS chars
       FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id`
    )
    .all(presetId) as Row[]
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const result = await showSaveDialog(win, {
    title: t('ui.exportScenes'),
    defaultPath: 'nais3-scenes.json',
    filters: [{ name: 'JSON', extensions: ['json'] }]
  })
  if (result.canceled || !result.filePath) return false
  const data = scenes.map((s) => ({
    name: s.name,
    prompt: s.prompt,
    negativePrompt: s.negative_prompt,
    width: s.width,
    height: s.height,
    ...(s.memo ? { memo: s.memo } : {}), // [custom] 씬 메모
    ...(s.transparent ? { transparent: true } : {}), // [custom] 씬별 투명 배경
    ...(s.refs_off ? { references: false } : {}), // [custom] 씬별 레퍼런스 끄기
    ...(s.i2i ? { img2img: i2iOf(JSON.parse(s.i2i)) } : {}), // [custom] 씬별 i2i
    ...(s.chars ? { characters: JSON.parse(s.chars) as SceneCharacter[] } : {}) // [custom] 씬별 인물
  }))
  // [custom] 프리셋 이름을 같이 적는다 — 감시 폴더가 이 이름으로 넣을 프리셋을 정한다
  const preset = getPresetName(presetId)
  writeFileSync(
    result.filePath,
    JSON.stringify({ version: 1, ...(preset ? { preset } : {}), scenes: data }, null, 2),
    'utf-8'
  )
  return true
}

export async function importScenesJson(
  presetId: number
): Promise<IpcInvokeMap['scenes:importJson']['res']> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const result = await showOpenDialog(win, {
    title: t('ui.importScenes'),
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }]
  })
  if (result.canceled || result.filePaths.length === 0) return { count: 0, canceled: true }
  const scenes = parseSceneImport(readFileSync(result.filePaths[0], 'utf-8'))
  if (!scenes) return { count: 0, unrecognized: true }
  const outcome = applyImportedScenes(presetId, scenes)
  return {
    // [custom] 같은 이름 씬이 없어 건너뛴 메모 줄은 세지 않는다
    count: outcome.added + outcome.updated + outcome.unchanged,
    ...(outcome.memos > 0 ? { memos: outcome.memos } : {}),
    ...(outcome.skipped > 0 ? { skipped: outcome.skipped } : {})
  }
}

/**
 * [custom] 태그 덧붙이기 — 쉼표로 나눈 태그 중 이미 있는 것(앞뒤 공백·대소문자 무시)은 건너뛴다.
 * extra가 없거나 비면 base 그대로.
 */
export function appendTags(base: string, extra: string | undefined): string {
  if (!extra || !extra.trim()) return base
  const key = (tag: string): string => tag.normalize('NFC').trim().toLowerCase()
  const have = new Set(base.split(',').map(key).filter(Boolean))
  const add: string[] = []
  for (const tag of extra.split(',')) {
    const k = key(tag)
    if (!k || have.has(k)) continue
    have.add(k)
    add.push(tag.trim())
  }
  if (add.length === 0) return base
  const head = base.replace(/[\s,]+$/, '')
  return head ? `${head}, ${add.join(', ')}` : add.join(', ')
}

/** [custom] 불러온 씬을 프리셋에 반영한 결과 (감시 폴더 알림용) */
export interface ImportApplyResult {
  added: number
  updated: number
  /** 내용이 같았던 씬 + 메모만 적은 줄(prompt 칸 없음)이 가리킨 씬 */
  unchanged: number
  /** 새로 추가했거나 내용이 바뀐 씬 (자동 생성 대상) */
  sceneIds: number[]
  /** 메모가 바뀐 씬 수 — 메모는 내용 변경이 아니라 다시 뽑지 않는다 */
  memos: number
  /** 메모만 적은 줄인데 같은 이름 씬이 없어 건너뛴 수 (씬을 새로 만들지 않는다) */
  skipped: number
  /** [custom] `markChanged: false`로 표시 없이 바꾼 있던 씬 수 (다시 뽑지도 않는다) */
  unmarked?: number
  /** [custom] `keepCover`로 대표를 고정한 씬 수 */
  keptCovers?: number
}

/**
 * [custom] 해석이 끝난 씬 목록을 프리셋에 반영한다 — 파일 고르기(importScenesJson)와
 * 감시 폴더(custom/watch-folder)가 같이 쓴다.
 */
export function applyImportedScenes(
  presetId: number,
  scenes: ImportedScene[],
  // [custom] 새 씬을 끝이 아니라 번호 자리에 끼운다 (감시 폴더)
  // [custom] markChanged: false = 있던 씬을 바꿔도 '변경 후 미생성' 표시를 붙이지 않고 다시 뽑지도 않는다
  {
    placeByNumber = false,
    markChanged = true
  }: { placeByNumber?: boolean; markChanged?: boolean } = {}
): ImportApplyResult {
  const addedIds: number[] = []
  const outcome: ImportApplyResult = {
    added: 0,
    updated: 0,
    unchanged: 0,
    sceneIds: [],
    memos: 0,
    skipped: 0
  }
  // [custom] 씬별 투명 배경 — 칸이 있을 때만 맞춘다. 바뀌면 다시 뽑을 씬으로 친다 (그림이 달라진다)
  const applyTransparent = (sceneId: number, value: boolean | undefined): void => {
    if (value === undefined || !setSceneTransparent(sceneId, value)) return
    if (!outcome.sceneIds.includes(sceneId)) outcome.sceneIds.push(sceneId)
  }
  // [custom] 씬별 레퍼런스 — 칸이 있을 때만 맞춘다. 바뀌면 다시 뽑을 씬으로 친다
  const applyReferences = (sceneId: number, value: boolean | undefined): void => {
    if (value === undefined || !setSceneReferencesOff(sceneId, !value)) return
    if (!outcome.sceneIds.includes(sceneId)) outcome.sceneIds.push(sceneId)
  }
  // [custom] 씬별 i2i — 칸이 있을 때만 맞춘다. 바뀌면 다시 뽑을 씬으로 친다
  const applyImg2Img = (sceneId: number, value: SceneImg2Img | null | undefined): void => {
    if (value === undefined || !setSceneImg2Img(sceneId, value)) return
    if (!outcome.sceneIds.includes(sceneId)) outcome.sceneIds.push(sceneId)
  }
  // [custom] 씬별 캐릭터 프롬프트 — 칸이 있을 때만 맞춘다. 바뀌면 다시 뽑을 씬으로 친다
  const applyCharacters = (sceneId: number, value: SceneCharacter[] | undefined): void => {
    if (value === undefined || !setSceneCharacters(sceneId, value)) return
    if (!outcome.sceneIds.includes(sceneId)) outcome.sceneIds.push(sceneId)
  }
  // [custom] 네거 짝 자동 붙이기 — 칸이 있을 때만 맞춘다. 바뀌면 다시 뽑을 씬으로 친다
  const applyAutoNegative = (sceneId: number, value: boolean | undefined): void => {
    if (value === undefined || !setSceneNegativeOff(sceneId, !value)) return
    if (!outcome.sceneIds.includes(sceneId)) outcome.sceneIds.push(sceneId)
  }
  const db = getDb()
  const max = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM gen_scenes WHERE preset_id = ?')
    .get(presetId) as { m: number }
  let order = max.m
  const stmt = db.prepare(
    'INSERT INTO gen_scenes (preset_id, name, prompt, negative_prompt, width, height, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  // [custom] 같은 프리셋에 같은 이름의 씬이 있으면 새로 추가하지 않고 그 씬의 내용만 교체한다.
  // 이름이 겹치는 씬이 여럿이면 가장 앞(sort_order 최소)의 것만 교체. 생성 이력·순서는 유지.
  const findByName = db.prepare(
    'SELECT id, prompt, negative_prompt, width, height FROM gen_scenes WHERE preset_id = ? AND name = ? ORDER BY sort_order ASC LIMIT 1'
  )
  const update = db.prepare(
    "UPDATE gen_scenes SET prompt = ?, negative_prompt = ?, width = ?, height = ?, updated_at = datetime('now') WHERE id = ?"
  )
  db.transaction(() => {
    for (let s of scenes) {
      // [custom] 보낸 칸만 바꾸기 — 같은 이름 씬이 있으면 빠진 칸은 지금 값을 쓴다
      const patching =
        s.patch === true || s.promptAppend !== undefined || s.negativeAppend !== undefined
      if (patching) {
        const cur = s.name
          ? (findByName.get(presetId, s.name) as
              | { prompt: string; negative_prompt: string; width: number; height: number }
              | undefined)
          : undefined
        if (cur) {
          s = {
            ...s,
            prompt: appendTags(s.prompt ?? cur.prompt, s.promptAppend),
            negativePrompt: appendTags(s.negativePrompt ?? cur.negative_prompt, s.negativeAppend),
            width: s.width ?? cur.width,
            height: s.height ?? cur.height
          }
        } else if (s.prompt !== undefined) {
          // 없는 씬은 보통처럼 새로 만든다 (붙일 칸은 뒤에 붙여서)
          s = {
            ...s,
            prompt: appendTags(s.prompt, s.promptAppend),
            negativePrompt: appendTags(s.negativePrompt ?? '', s.negativeAppend)
          }
        }
      }
      // [custom] prompt 칸이 없는 줄 — 같은 이름 씬의 내용은 그대로 두고 메모만 바꾼다.
      // 다른 내용 칸(negativePrompt·width·height)도 보지 않고, 같은 이름 씬이 없으면 만들지 않는다.
      if (s.prompt === undefined) {
        const target = s.name
          ? (findByName.get(presetId, s.name) as { id: number } | undefined)
          : undefined
        if (!target) {
          outcome.skipped++
          continue
        }
        outcome.unchanged++
        if (s.memo !== undefined && setSceneMemo(target.id, s.memo)) outcome.memos++
        applyTransparent(target.id, s.transparent)
        applyAutoNegative(target.id, s.autoNegative)
        applyReferences(target.id, s.references)
        applyImg2Img(target.id, s.img2img)
        applyCharacters(target.id, s.characters)
        continue
      }
      const name = s.name ?? t('ui.scene')
      const existing = s.name
        ? (findByName.get(presetId, name) as
            | { id: number; prompt: string; negative_prompt: string; width: number; height: number }
            | undefined)
        : undefined
      if (existing) {
        const next = {
          prompt: s.prompt,
          negative: s.negativePrompt ?? '',
          width: s.width ?? 832,
          height: s.height ?? 1216
        }
        // 내용이 같으면 건드리지 않는다 — 전체 JSON을 다시 불러와도 실제로 바뀐 씬에만 표시가 붙는다
        if (
          existing.prompt !== next.prompt ||
          existing.negative_prompt !== next.negative ||
          existing.width !== next.width ||
          existing.height !== next.height
        ) {
          if (markChanged)
            markSceneChanged(existing.id, {
              prompt: existing.prompt,
              negative: existing.negative_prompt
            })
          update.run(next.prompt, next.negative, next.width, next.height, existing.id)
          outcome.updated++
          outcome.sceneIds.push(existing.id)
        } else outcome.unchanged++
        // [custom] 메모가 적혀 있으면 바꾼다 (빈 글자면 지움, 칸이 없으면 그대로) — 다시 뽑을 일은 아니다
        if (s.memo !== undefined && setSceneMemo(existing.id, s.memo)) outcome.memos++
        applyTransparent(existing.id, s.transparent)
        applyAutoNegative(existing.id, s.autoNegative)
        applyReferences(existing.id, s.references)
        applyImg2Img(existing.id, s.img2img)
        applyCharacters(existing.id, s.characters)
        continue
      }
      outcome.added++
      const inserted = stmt.run(
        presetId,
        name,
        s.prompt,
        s.negativePrompt ?? '',
        s.width ?? 832,
        s.height ?? 1216,
        ++order
      )
      outcome.sceneIds.push(Number(inserted.lastInsertRowid))
      addedIds.push(Number(inserted.lastInsertRowid)) // [custom]
      if (s.memo && setSceneMemo(Number(inserted.lastInsertRowid), s.memo)) outcome.memos++ // [custom]
      if (s.transparent) setSceneTransparent(Number(inserted.lastInsertRowid), true) // [custom]
      if (s.autoNegative === false) setSceneNegativeOff(Number(inserted.lastInsertRowid), true) // [custom]
      if (s.references === false) setSceneReferencesOff(Number(inserted.lastInsertRowid), true) // [custom]
      if (s.img2img) setSceneImg2Img(Number(inserted.lastInsertRowid), s.img2img) // [custom]
      if (s.characters?.length) setSceneCharacters(Number(inserted.lastInsertRowid), s.characters) // [custom]
    }
  })()
  // [custom] 다시 뽑아도 대표 유지 — 뽑기 전에 지금 대표를 고정한다 (그림이 없는 새 씬은 해당 없음)
  const keepNames = scenes.filter((s) => s.keepCover && s.name).map((s) => s.name as string)
  if (keepNames.length > 0) {
    const ids = keepNames
      .map((name) => (findByName.get(presetId, name) as { id: number } | undefined)?.id)
      .filter((id): id is number => id !== undefined)
    outcome.keptCovers = pinCovers(ids).length
  }
  // [custom] 새 씬을 번호 자리에 — 있던 씬의 순서는 그대로 둔다
  if (placeByNumber && addedIds.length > 0)
    reorderScenes(placeScenesByNumber(sceneOrder(presetId), addedIds))
  // [custom] 표시 없이 바꾸기 — 있던 씬은 자동 생성 대상에서 뺀다 (새 씬은 그대로 뽑는다)
  if (!markChanged) {
    const kept = outcome.sceneIds.filter((id) => addedIds.includes(id))
    outcome.unmarked = outcome.sceneIds.length - kept.length
    outcome.sceneIds = kept
  }
  return outcome
}

type ZipEntry = { file_path: string; name: string }

async function zipFiles(entries: ZipEntry[], defaultName: string): Promise<number> {
  if (entries.length === 0) return 0
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const result = await showSaveDialog(win, {
    title: t('ui.exportZip'),
    defaultPath: defaultName,
    filters: [{ name: 'ZIP', extensions: ['zip'] }]
  })
  if (result.canceled || !result.filePath) return 0
  // Streamed one file at a time; a file deleted since the rows were read is skipped
  return writeZipFile(result.filePath, async (zip) => {
    const used = new Set<string>()
    for (const e of entries) {
      let name = e.name
      while (used.has(name)) name = `_${name}` // 동명 씬 충돌 폴백
      if (await zip.addFile(name, e.file_path, { compress: false })) used.add(name)
    }
    return used.size
  })
}

/**
 * 씬별 내보낼 이미지 선정 + 이름 (NAIS2 ExportDialog와 동일):
 * 즐겨찾기가 있으면 즐겨찾기 전부, 없으면 최상단(썸네일=최신) 1장.
 * 이름은 씬 이름 그대로 — 한 씬에서 여러 장(즐겨찾기 다수)일 때만 _1, _2 접미사.
 */
function zipEntriesForScenes(sceneIds: number[]): ZipEntry[] {
  const db = getDb()
  const entries: ZipEntry[] = []
  for (const sceneId of sceneIds) {
    const scene = db.prepare('SELECT name FROM gen_scenes WHERE id = ?').get(sceneId) as
      { name: string } | undefined
    if (!scene) continue
    const favorites = db
      .prepare('SELECT file_path FROM images WHERE scene_id = ? AND favorite = 1 ORDER BY id DESC')
      .all(sceneId) as { file_path: string }[]
    const picks =
      favorites.length > 0
        ? favorites
        : (db
            .prepare('SELECT file_path FROM images WHERE scene_id = ? ORDER BY id DESC LIMIT 1')
            .all(sceneId) as { file_path: string }[])
    const safe = scene.name.replace(/[/\\:*?"<>|]/g, '_').trim() || `씬-${sceneId}`
    picks.forEach((p, i) => {
      const suffix = picks.length > 1 ? `_${i + 1}` : ''
      entries.push({
        file_path: p.file_path,
        name: `${safe}${suffix}${extname(p.file_path) || '.png'}`
      })
    })
  }
  return entries
}

/** 활성 프리셋의 씬들을 ZIP으로 (NAIS2 방식 — 즐겨찾기 우선, 없으면 최상단 1장) */
export async function exportZip(presetId: number): Promise<number> {
  const sceneIds = (
    getDb()
      .prepare('SELECT id FROM gen_scenes WHERE preset_id = ? ORDER BY sort_order, id')
      .all(presetId) as { id: number }[]
  ).map((r) => r.id)
  const presetName = (getPresetName(presetId) ?? '씬').replace(/[/\\:*?"<>|]/g, '_')
  return zipFiles(zipEntriesForScenes(sceneIds), `${presetName}_${Date.now()}.zip`)
}

/** 선택한 씬들을 ZIP으로 — 선정/이름 규칙은 전체 내보내기와 동일 */
export async function bulkExportZip(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0
  return zipFiles(zipEntriesForScenes(ids), `scenes_${Date.now()}.zip`)
}
