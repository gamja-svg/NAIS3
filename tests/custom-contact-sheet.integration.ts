import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  inRange,
  parseRange,
  referenceOn,
  sheetLayout,
  sheetPaths
} from '../src/main/custom/contact-sheet'
import { runWatchRequest } from '../src/main/custom/top-set'
import { closeDb, getDb, initDb } from '../src/main/db'
import { createPreset, createScene, setSceneMemo } from '../src/main/scenes/repo'
import sharp from '../src/main/sharp'

// [custom] 모아보기 요청: 씬 그림을 jpg 한 장(또는 여러 장)으로 모으고, 쓴 그림·빈 씬·레퍼런스 켠 씬을 적는다
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {},
  shell: { trashItem: async () => undefined }
}))

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-custom-sheet-'))
  initDb()
})
afterEach(() => {
  closeDb()
  rmSync(environment.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

const T0 = Date.parse('2026-12-11T05:00:00Z')

async function picture(color: [number, number, number]): Promise<Buffer> {
  return sharp({
    create: {
      width: 64,
      height: 96,
      channels: 3,
      background: { r: color[0], g: color[1], b: color[2] }
    }
  })
    .webp({ lossless: true })
    .toBuffer()
}

/** 씬 그림 하나 — at = 파일 수정 시각, ref = 레퍼런스를 켜고 뽑음 */
async function image(
  scene: number,
  file: string,
  at: number,
  opts: { ref?: boolean; color?: [number, number, number]; payload?: boolean } = {}
): Promise<string> {
  const dir = join(environment.directory, 'scenes', String(scene))
  mkdirSync(dir, { recursive: true })
  const path = join(dir, file)
  writeFileSync(path, await picture(opts.color ?? [200, 50, 50]))
  utimesSync(path, new Date(at), new Date(at))
  const payload =
    opts.payload === false
      ? 'not json'
      : JSON.stringify({
          input: 'x',
          parameters: opts.ref
            ? {
                director_reference_descriptions: [
                  { caption: { base_caption: 'character', char_captions: [] } }
                ]
              }
            : { director_reference_descriptions: null }
        })
  getDb()
    .prepare(
      `INSERT INTO images (file_path, payload_json, kind, seed, scene_id, favorite, created_at)
       VALUES (?, ?, 'scene', 1, ?, 0, '2026-12-11 10:00:00')`
    )
    .run(path, payload, scene)
  return path
}

const watch = (): string => {
  const dir = join(environment.directory, 'watch')
  mkdirSync(dir, { recursive: true })
  return dir
}
const request = (name: string, body: unknown): string => {
  writeFileSync(join(watch(), name), JSON.stringify(body))
  return name
}
const result = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(watch(), name.replace('.request.json', '.result.json')), 'utf-8'))

describe('custom: contact sheet helpers', () => {
  it('reads ranges, layout limits, sheet names and the reference flag', () => {
    expect(parseRange('101-250')).toEqual([101, 250])
    expect(parseRange('250~101')).toEqual([101, 250])
    expect(parseRange('904')).toEqual([904, 904])
    expect(parseRange('x')).toBeNull()
    expect(inRange('904b', [901, 905])).toBe(true)
    expect(inRange('메모', [1, 9999])).toBe(false)
    expect(sheetLayout({})).toEqual({ cols: 5, tile: 288, perSheet: 20, quality: 80 })
    // 4열 × 10행이면 긴 변 1600을 넘지 않게 칸을 줄인다
    expect(sheetLayout({ cols: 4, perSheet: 40, tile: 288 }).tile).toBe(160)
    // 씬이 4개뿐이면 한 줄 — 줄일 필요 없음
    expect(sheetLayout({ cols: 4, perSheet: 40, tile: 288 }, 4).tile).toBe(288)
    expect(sheetPaths('a/b.jpg', 1)).toEqual(['a/b.jpg'])
    expect(sheetPaths('a/b.jpg', 2)).toEqual(['a/b_1.jpg', 'a/b_2.jpg'])
    expect(referenceOn('{"parameters":{"director_reference_descriptions":[{}]}}')).toBe(true)
    expect(referenceOn('{"parameters":{"director_reference_descriptions":null}}')).toBe(false)
    expect(referenceOn('{"parameters":{}}')).toBe(false)
    expect(referenceOn(null)).toBeNull()
  })
})

describe('custom: contact sheet request', () => {
  it(
    'puts the latest picture of each scene on a sheet and reports missing and reference scenes',
    { timeout: 180_000 },
    async () => {
      const preset = createPreset('주루마블_3P시험_1')
      const s901 = createScene(preset, '901')
      const s902 = createScene(preset, '902')
      createScene(preset, '903')
      const s904b = createScene(preset, '904b')
      setSceneMemo(s901, '서진 건배 컷 아주 긴 메모가 들어가면 잘린다')
      await image(s901, '901.webp', T0)
      await image(s901, '901_2.webp', T0 + 60_000, { color: [50, 200, 50] })
      await image(s902, '902.webp', T0, { ref: true })
      await image(s904b, '904b.webp', T0, { payload: false })
      const to = join(environment.directory, 'out', 'sheet.jpg')
      const file = request('s.request.json', {
        action: 'contactSheet',
        preset: '주루마블_3P시험_1',
        range: '901-905',
        cols: 2,
        tile: 200,
        to
      })
      const started = Date.now()
      const event = await runWatchRequest(watch(), file)
      // Windows 첫 글자 그리기는 글꼴 목록을 읽느라 느릴 수 있다 — 걸린 시간을 남긴다
      console.log(`[contact sheet] ${Date.now() - started}ms labels=${String(result(file).labels)}`)
      expect(event.errors).toEqual([])
      expect(event.ok).toBe(true)
      const r = result(file)
      expect(r.sheets).toEqual([to])
      expect((r.tiles as { scene: string; file: string }[]).map((x) => [x.scene, x.file])).toEqual([
        ['901', '901_2.webp'],
        ['902', '902.webp'],
        ['904b', '904b.webp']
      ])
      expect(r.missing).toEqual(['903'])
      expect(r.refOn).toEqual(['902'])
      expect(r.refCheck).toBe(true)
      expect(r.refUnknown).toEqual(['904b'])
      const meta = await sharp(readFileSync(to)).metadata()
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 400, 400])
      // 왼쪽 위 칸: 초록(최신 그림) + 검은 띠
      const { data } = await sharp(readFileSync(to)).raw().toBuffer({ resolveWithObject: true })
      const px = (x: number, y: number): number[] =>
        Array.from(data.subarray((y * 400 + x) * 3, (y * 400 + x) * 3 + 3))
      const centre = px(100, 120)
      expect(centre[1]).toBeGreaterThan(150)
      expect(centre[0]).toBeLessThan(100)
      expect(Math.max(...px(4, 4))).toBeLessThan(80)
      // 씬 번호 글씨 — Windows(sharp 네이티브)는 글자를 그린다. Linux Electron(wasm)은 글자 그리기가 없어 labels: false
      if (process.platform === 'win32') {
        expect(r.labels).toBeUndefined()
        let white = 0
        for (let y = 2; y < 24; y++)
          for (let x = 2; x < 120; x++) if (Math.min(...px(x, y)) > 200) white++
        expect(white).toBeGreaterThan(10)
      } else if (r.labels === false) expect(Math.max(...px(4, 4))).toBeLessThan(80)
      // 그림이 없는 칸(903 = 세 번째)은 회색
      const grey = px(30, 300)
      expect(Math.abs(grey[0] - 85)).toBeLessThan(20)
    }
  )

  it(
    'keeps the given scene order, uses the cover with pick top, filters by since and splits sheets',
    { timeout: 180_000 },
    async () => {
      const preset = createPreset('순서')
      const a = createScene(preset, '1')
      const b = createScene(preset, '2')
      const c = createScene(preset, '3')
      await image(a, '1.webp', T0)
      await image(b, '2.webp', T0 + 120_000)
      await image(c, '3.webp', T0 + 120_000)
      await image(c, '3_2.webp', T0 + 240_000)
      const to = join(environment.directory, 'out', 'p.jpg')
      const file = request('o.request.json', {
        action: 'contactSheet',
        preset: '순서',
        scenes: ['3', '1', '없는씬', '2'],
        since: new Date(T0 + 60_000).toISOString(),
        perSheet: 3,
        to
      })
      await runWatchRequest(watch(), file)
      const r = result(file)
      expect(r.sheets).toEqual([
        join(environment.directory, 'out', 'p_1.jpg'),
        join(environment.directory, 'out', 'p_2.jpg')
      ])
      expect((r.tiles as { scene: string; file: string }[]).map((x) => [x.scene, x.file])).toEqual([
        ['3', '3_2.webp'],
        ['2', '2.webp']
      ])
      expect(r.missing).toEqual(['1', '없는씬'])

      // pick top = 대표 그림 (가장 먼저 저장한 그림이 아닌, 씬의 대표)
      const top = request('t.request.json', {
        action: 'contactSheet',
        preset: '순서',
        scenes: ['3'],
        pick: 'top',
        to
      })
      await runWatchRequest(watch(), top)
      expect((result(top).tiles as { file: string }[])[0].file).toMatch(/^3(_2)?\.webp$/)
    }
  )

  it('reports a missing preset, a bad range and a bad time', async () => {
    createPreset('있음')
    const cases: [string, unknown][] = [
      ['a.request.json', { action: 'contactSheet', preset: '없음' }],
      ['b.request.json', { action: 'contactSheet', preset: '있음', range: 'abc' }],
      ['c.request.json', { action: 'contactSheet', preset: '있음', since: 'yesterday' }],
      ['d.request.json', { action: 'contactSheet', preset: '있음' }]
    ]
    for (const [name, body] of cases) {
      const event = await runWatchRequest(watch(), request(name, body))
      expect(event.ok).toBe(false)
      expect(event.errors).toHaveLength(1)
    }
  })
})
