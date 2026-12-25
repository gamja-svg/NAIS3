import { getDb } from '../db'

/**
 * [custom] 다시 뽑아도 대표 유지 (keepCover).
 *
 * 씬의 대표 그림은 `즐겨찾기 먼저, 그다음 최신`이다. 즐겨찾기가 없는 씬은 새로 뽑은 그림이 바로 대표가
 * 되므로, 검열해 둔 그림이 검열 안 된 새 그림에 밀려난다. 뽑기 전에 지금 대표를 즐겨찾기로 고정해 두면
 * 새 그림은 목록 뒤에 붙고 대표는 그대로다 (setCover와 같은 방식).
 *
 * - 요청·씬 JSON·MCP의 `keepCover: true` — 그 씬들만 뽑기 전에 고정한다.
 * - 프리셋 기본값 (`custom_preset_keep_cover`) — 그 프리셋의 씬은 어느 길로 뽑든 저장 직전에 고정한다.
 */

let ready: object | null = null
function db(): ReturnType<typeof getDb> {
  const database = getDb()
  if (ready !== database) {
    database.exec(
      'CREATE TABLE IF NOT EXISTS custom_preset_keep_cover (preset_id INTEGER PRIMARY KEY)'
    )
    ready = database
  }
  return database
}

/** 이 프리셋은 다시 뽑아도 대표를 유지한다 */
export function isPresetKeepCover(presetId: number): boolean {
  return (
    db().prepare('SELECT 1 FROM custom_preset_keep_cover WHERE preset_id = ?').get(presetId) !==
    undefined
  )
}

/** 프리셋 기본값을 켜고 끈다. 지운 프리셋의 줄은 함께 치운다 */
export function setPresetKeepCover(presetId: number, on: boolean): void {
  const database = db()
  database
    .prepare(
      'DELETE FROM custom_preset_keep_cover WHERE preset_id NOT IN (SELECT id FROM scene_presets)'
    )
    .run()
  if (on)
    database
      .prepare('INSERT OR IGNORE INTO custom_preset_keep_cover (preset_id) VALUES (?)')
      .run(presetId)
  else database.prepare('DELETE FROM custom_preset_keep_cover WHERE preset_id = ?').run(presetId)
}

/** 기본값이 켜진 프리셋 id들 */
export function keepCoverPresetIds(): number[] {
  return (
    db().prepare('SELECT preset_id AS id FROM custom_preset_keep_cover').all() as { id: number }[]
  ).map((r) => r.id)
}

/**
 * 그림이 있는데 즐겨찾기가 없는 씬은 지금 대표(최신 그림)를 즐겨찾기로 고정한다.
 * 이미 즐겨찾기가 있는 씬은 새 그림이 대표를 빼앗지 못하므로 그대로 둔다. 고정한 씬 id를 돌려준다.
 */
export function pinCovers(sceneIds: number[]): number[] {
  const database = db()
  const hasFavorite = database.prepare(
    'SELECT 1 FROM images WHERE scene_id = ? AND favorite = 1 LIMIT 1'
  )
  const latest = database.prepare(
    'SELECT id FROM images WHERE scene_id = ? ORDER BY id DESC LIMIT 1'
  )
  const pin = database.prepare('UPDATE images SET favorite = 1 WHERE id = ?')
  const pinned: number[] = []
  database.transaction(() => {
    for (const id of new Set(sceneIds)) {
      if (hasFavorite.get(id)) continue
      const row = latest.get(id) as { id: number } | undefined
      if (!row) continue
      pin.run(row.id)
      pinned.push(id)
    }
  })()
  return pinned
}

/** 저장 직전 — 프리셋 기본값이 켜져 있으면 그 씬의 대표를 고정한다 */
export function keepCoverBeforeSave(scene: { id: number; presetId: number }): void {
  if (isPresetKeepCover(scene.presetId)) pinCovers([scene.id])
}
