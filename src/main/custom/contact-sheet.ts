import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { dirname, extname, isAbsolute, join, resolve } from 'path'
import type { WatchRequestEvent } from '../../shared/types'
import { sceneNumberKey } from '../../shared/custom-scene-order'
import { getDb } from '../db'
import { t } from '../i18n'
import { isMemoryPath, scenesRoot } from '../images/storage'
import { listPresets, listScenes } from '../scenes/repo'
import sharp from '../sharp'

/**
 * [custom] 모아보기 — 프리셋의 씬 그림을 한 장(또는 여러 장)의 jpg로 모은다.
 * 클쟝이 검수할 때 그림을 한 장씩 가져오지 않고 이 파일만 보면 되게.
 *
 * `{ "action": "contactSheet", "preset": "이름", "scenes": ["121"] | "range": "101-250",
 *    "pick": "latest" | "top", "since": "2026-12-11T14:00:00+09:00",
 *    "perSheet": 20, "cols": 5, "tile": 288, "quality": 80, "to": "F:\\…\\이름.jpg" }`
 * - scenes·range 둘 다 없으면 프리셋 전체. pick latest = 씬 그림 중 파일 수정 시각이 가장 늦은 것, top = 대표 그림.
 * - since 뒤에 만든 그림만 넣는다. 그림이 없는 씬은 회색 칸 '없음'으로 자리를 채운다.
 * - perSheet를 넘으면 `_1.jpg`, `_2.jpg`…로 나눈다. 한 장의 긴 변은 1600px을 넘지 않는다.
 * - 결과 파일: sheets, tiles(칸마다 쓴 파일), missing, refOn(레퍼런스를 켜고 뽑은 씬), refCheck.
 */

export const SHEET_MAX_SIDE = 1600
const GAP = 2
const BG = { r: 24, g: 24, b: 24 }
const EMPTY = { r: 85, g: 85, b: 85 }

type Body = Record<string, unknown>
const norm = (s: string): string => s.normalize('NFC').trim().toLowerCase()

export interface SheetLayout {
  cols: number
  tile: number
  perSheet: number
  quality: number
}

const intIn = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback
}

/** 칸 수·크기를 정리한다 — 한 장의 긴 변이 1600px을 넘으면 칸을 줄인다 */
export function sheetLayout(body: Body, count = Infinity): SheetLayout {
  const perSheet = intIn(body.perSheet, 1, 100, 20)
  const cols = Math.min(perSheet, intIn(body.cols, 1, 10, 5))
  // 실제로 가장 많이 들어가는 장의 줄 수 기준
  const rows = Math.ceil(Math.min(perSheet, Math.max(1, count)) / cols)
  let tile = intIn(body.tile, 64, 512, 288)
  tile = Math.min(tile, Math.floor(SHEET_MAX_SIDE / Math.max(cols, rows)))
  return { cols, tile, perSheet, quality: intIn(body.quality, 30, 95, 80) }
}

/** "101-250" → [101, 250] (한쪽만 있으면 그쪽 끝까지) */
export function parseRange(raw: unknown): [number, number] | null {
  if (typeof raw !== 'string') return null
  const m = /^\s*(\d*)\s*[-~]\s*(\d*)\s*$/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
  if (!m) return null
  const lo = m[1] ? Number(m[1]) : 0
  const hi = m[2] === undefined ? lo : m[2] ? Number(m[2]) : Infinity
  return lo <= hi ? [lo, hi] : [hi, lo]
}

/** 씬 이름의 앞 번호가 범위 안인지 (904b → 904) */
export function inRange(name: string, range: [number, number]): boolean {
  const key = sceneNumberKey(name)
  return !!key && key[0] >= range[0] && key[0] <= range[1]
}

/** 보낸 요청에 레퍼런스(director_reference_descriptions)가 있었는지. 못 읽으면 null */
export function referenceOn(payloadJson: string | null | undefined): boolean | null {
  if (!payloadJson) return null
  try {
    const body = JSON.parse(payloadJson) as { parameters?: Record<string, unknown> }
    const refs = body?.parameters?.director_reference_descriptions
    return Array.isArray(refs) ? refs.length > 0 : refs != null
  } catch {
    return null
  }
}

/** 시트 파일 경로 — 여러 장이면 `_1`, `_2`… */
export function sheetPaths(base: string, count: number): string[] {
  if (count <= 1) return [base]
  const ext = extname(base)
  const stem = base.slice(0, base.length - ext.length)
  return Array.from({ length: count }, (_, i) => `${stem}_${i + 1}${ext}`)
}

const stamp = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const escapeMarkup = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 한글이 나오는 시스템 글꼴 파일 (Windows: 맑은 고딕) — 없으면 글꼴 이름만으로 찾는다 */
function koreanFont(): { font: string; fontfile?: string } {
  const windir = process.env.WINDIR || process.env.SystemRoot
  if (windir)
    for (const [file, family] of [
      ['malgunbd.ttf', 'Malgun Gothic Bold'],
      ['malgun.ttf', 'Malgun Gothic']
    ]) {
      const path = join(windir, 'Fonts', file)
      if (existsSync(path)) return { font: family, fontfile: path }
    }
  return { font: 'Noto Sans CJK KR Bold' }
}

/** 왼쪽 위 검은 띠 + 흰 글씨 — 칸보다 길면 자른다 */
async function labelImage(text: string, maxWidth: number, px: number): Promise<Buffer | null> {
  const { font, fontfile } = koreanFont()
  try {
    const glyphs = await sharp({
      text: {
        text: `<span foreground="white">${escapeMarkup(text)}</span>`,
        font: `${font} ${px}`,
        ...(fontfile ? { fontfile } : {}),
        rgba: true,
        dpi: 72,
        wrap: 'none'
      }
    })
      .png()
      .toBuffer({ resolveWithObject: true })
    const padX = Math.round(px * 0.4)
    const padY = Math.round(px * 0.2)
    const w = Math.min(maxWidth, glyphs.info.width + padX * 2)
    const h = glyphs.info.height + padY * 2
    const textPart =
      glyphs.info.width > w - padX * 2
        ? await sharp(glyphs.data)
            .extract({ left: 0, top: 0, width: w - padX * 2, height: glyphs.info.height })
            .png()
            .toBuffer()
        : glyphs.data
    return await sharp({
      create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.78 } }
    })
      .composite([{ input: textPart, left: padX, top: padY }])
      .png()
      .toBuffer()
  } catch {
    // libvips에 글자 그리기(text)가 없는 빌드 — 글씨 없이 그림만 넣는다
    return null
  }
}

export interface Pick {
  file: string
  mtime: number
  payload: string | null
}

interface ImageRow {
  file_path: string
  payload_json: string | null
}

function sceneImages(sceneId: number): ImageRow[] {
  return getDb()
    .prepare('SELECT file_path, payload_json FROM images WHERE scene_id = ?')
    .all(sceneId) as ImageRow[]
}

function mtimeOf(file: string): number | null {
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

/** 씬 하나에서 넣을 그림 — 없으면 null */
function pickImage(
  sceneId: number,
  thumbnailPath: string,
  mode: 'latest' | 'top',
  since: number | null
): Pick | null {
  const rows = sceneImages(sceneId).filter(
    (r) => r.file_path && !isMemoryPath(r.file_path) && existsSync(r.file_path)
  )
  const candidates: Pick[] = []
  if (mode === 'top') {
    if (thumbnailPath && !isMemoryPath(thumbnailPath)) {
      const mtime = mtimeOf(thumbnailPath)
      if (mtime !== null)
        candidates.push({
          file: thumbnailPath,
          mtime,
          payload: rows.find((r) => r.file_path === thumbnailPath)?.payload_json ?? null
        })
    }
  } else
    for (const r of rows) {
      const mtime = mtimeOf(r.file_path)
      if (mtime !== null) candidates.push({ file: r.file_path, mtime, payload: r.payload_json })
    }
  const ok = candidates.filter((c) => since === null || c.mtime >= since)
  ok.sort((a, b) => b.mtime - a.mtime)
  return ok[0] ?? null
}

const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p

export interface Cell {
  scene: string
  memo: string
  pick: Pick | null
}

/** 시트 한 장을 그린다 — 글씨를 다 넣었으면 true */
export async function drawSheet(cells: Cell[], layout: SheetLayout, out: string): Promise<boolean> {
  let labels = true
  const { cols, tile, quality } = layout
  const rows = Math.ceil(cells.length / cols)
  const inner = tile - GAP * 2
  const px = Math.max(11, Math.round(tile * 0.05))
  const parts: { input: Buffer; left: number; top: number }[] = []
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    const left = (i % cols) * tile + GAP
    const top = Math.floor(i / cols) * tile + GAP
    let picture: Buffer | null = null
    if (cell.pick)
      try {
        // 파일을 읽어 넘긴다 — 경로로 열면 Windows에서 그림이 잠긴 채로 남을 수 있다
        picture = await sharp(readFileSync(cell.pick.file))
          .resize(inner, inner, { fit: 'contain', background: { ...BG, alpha: 1 } })
          .flatten({ background: BG })
          .png()
          .toBuffer()
      } catch {
        picture = null
      }
    if (picture) parts.push({ input: picture, left, top })
    else {
      parts.push({
        input: await sharp({
          create: { width: inner, height: inner, channels: 3, background: EMPTY }
        })
          .png()
          .toBuffer(),
        left,
        top
      })
      const empty = await labelImage(t('ui.customContactSheetEmpty'), inner, px * 2)
      if (!empty) labels = false
      else {
        const meta = await sharp(empty).metadata()
        parts.push({
          input: empty,
          left: left + Math.max(0, Math.round((inner - (meta.width ?? 0)) / 2)),
          top: top + Math.max(0, Math.round((inner - (meta.height ?? 0)) / 2))
        })
      }
    }
    const label = await labelImage(cell.memo ? `${cell.scene} ${cell.memo}` : cell.scene, inner, px)
    if (label) parts.push({ input: label, left, top })
    else labels = false
  }
  mkdirSync(dirname(out), { recursive: true })
  const jpg = await sharp({
    create: { width: cols * tile, height: rows * tile, channels: 3, background: BG }
  })
    .composite(parts)
    .jpeg({ quality, mozjpeg: false })
    .toBuffer()
  writeFileSync(out, jpg)
  return labels
}

/** 모아보기 요청이면 처리하고 true (결과와 오류는 event에 적는다) */
export async function runContactSheetRequest(
  body: Body,
  event: WatchRequestEvent,
  requestPath: string
): Promise<boolean> {
  if (body.action !== 'contactSheet') return false
  const name = typeof body.preset === 'string' ? body.preset.trim() : ''
  if (!name) {
    event.errors.push(t('ui.customRequestNoPreset'))
    return true
  }
  const presets = listPresets()
  const preset =
    presets.find((p) => p.name.trim() === name) ?? presets.find((p) => norm(p.name) === norm(name))
  if (!preset) {
    event.errors.push(t('ui.customRequestPresetNotFoundValue', name))
    return true
  }
  const mode = body.pick === 'top' ? 'top' : 'latest'
  let since: number | null = null
  if (typeof body.since === 'string' && body.since.trim()) {
    since = Date.parse(body.since)
    if (Number.isNaN(since)) {
      event.errors.push(t('ui.customContactSheetBadSinceValue', body.since))
      return true
    }
  }

  // 넣을 씬 — scenes 목록(그 순서대로) / range / 전체
  const all = listScenes(preset.id)
  let chosen: { id: number | null; name: string; memo: string; thumbnailPath: string }[]
  if (Array.isArray(body.scenes) && body.scenes.length > 0) {
    chosen = body.scenes
      .filter((s): s is string | number => typeof s === 'string' || typeof s === 'number')
      .map((s) => {
        const wanted = String(s).normalize('NFC').trim()
        const scene = all.find((x) => x.name.normalize('NFC').trim() === wanted)
        return scene
          ? {
              id: scene.id,
              name: scene.name,
              memo: scene.memo ?? '',
              thumbnailPath: scene.thumbnailPath
            }
          : { id: null, name: wanted, memo: '', thumbnailPath: '' }
      })
  } else {
    const range = body.range !== undefined ? parseRange(body.range) : null
    if (body.range !== undefined && !range) {
      event.errors.push(t('ui.customContactSheetBadRangeValue', String(body.range)))
      return true
    }
    chosen = all
      .filter((s) => !range || inRange(s.name, range))
      .map((s) => ({ id: s.id, name: s.name, memo: s.memo ?? '', thumbnailPath: s.thumbnailPath }))
  }
  if (chosen.length === 0) {
    event.errors.push(t('ui.customContactSheetNoScenes'))
    return true
  }

  const layout = sheetLayout(body, chosen.length)
  const cells: Cell[] = chosen.map((s) => ({
    scene: s.name,
    memo: s.memo.replace(/\s+/g, ' ').trim(),
    pick: s.id === null ? null : pickImage(s.id, s.thumbnailPath, mode, since)
  }))

  // 저장 자리 — to(상대 경로는 요청 파일 기준) / 씬 폴더의 _모아보기
  const raw = typeof body.to === 'string' ? body.to.trim() : ''
  let base = raw
    ? isAbsolute(raw)
      ? raw
      : resolve(dirname(requestPath), raw)
    : join(
        scenesRoot(),
        preset.name.replace(/[/\\:*?"<>|]/g, '_').trim() || '기본',
        '_모아보기',
        `${stamp(new Date())}.jpg`
      )
  if (!/\.jpe?g$/i.test(base)) base += '.jpg'

  const chunks: Cell[][] = []
  for (let i = 0; i < cells.length; i += layout.perSheet)
    chunks.push(cells.slice(i, i + layout.perSheet))
  const paths = sheetPaths(base, chunks.length)
  const sheets: string[] = []
  let labels = true
  for (let i = 0; i < chunks.length; i++) {
    try {
      if (!(await drawSheet(chunks[i], layout, paths[i]))) labels = false
      sheets.push(paths[i])
    } catch (e) {
      event.errors.push(`${paths[i]}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const refOn: string[] = []
  const refUnknown: string[] = []
  for (const cell of cells) {
    if (!cell.pick) continue
    const on = referenceOn(cell.pick.payload)
    if (on === null) refUnknown.push(cell.scene)
    else if (on) refOn.push(cell.scene)
  }
  const picked = cells.filter((c) => c.pick).length
  event.contactSheet = {
    preset: preset.name,
    pick: mode,
    sheets,
    tiles: cells
      .filter((c) => c.pick)
      .map((c) => ({
        scene: c.scene,
        file: baseName(c.pick!.file),
        mtime: new Date(c.pick!.mtime).toISOString()
      })),
    missing: cells.filter((c) => !c.pick).map((c) => c.scene),
    refOn,
    refCheck: picked === 0 || refUnknown.length < picked,
    ...(refUnknown.length > 0 ? { refUnknown } : {}),
    // 씬 번호 글씨를 못 넣은 경우에만 (글꼴·글자 그리기 문제)
    ...(labels ? {} : { labels: false })
  }
  return true
}
