import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markAutoCensored, openCensor, saveCensor } from '../src/main/custom/censor'
import {
  autoCensorShapes,
  planAutoCensor,
  readPicture,
  runAutoCensorPreset,
  setAutoCensorDetector,
  setAutoCensorHooks
} from '../src/main/custom/censor-auto'
import type { AutoFound } from '../src/main/custom/censor-auto-core'
import { runWatchRequest } from '../src/main/custom/top-set'
import { closeDb, getDb, initDb } from '../src/main/db'
import { setSetting } from '../src/main/db/settings'
import { createPreset, createScene, listScenes } from '../src/main/scenes/repo'
import sharp from '../src/main/sharp'
import { AUTO_PAD_KEY } from '../src/shared/custom-censor-auto'

// [custom] 딸깍 검열: 전체 딸깍은 태그가 있는 씬만 칠하고 '확인 전 자동칠'로 남긴다. 사람이 확인하면 표시가 빠진다
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {},
  shell: { trashItem: async () => undefined }
}))

const W = 16
const H = 16
const MARK = 'nais3-auto-censor'

/** 그림 이름(파일 이름)마다 감지 모델이 찾았다고 할 자리 — 4×4 네모 */
let plan: Record<string, { cls: number; conf: number; x: number; y: number }[]> = {}

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-custom-autocensor-'))
  initDb()
  plan = {}
  setAutoCensorDetector(async (path) => {
    const pic = await readPicture(path)
    const found: AutoFound[] = (plan[basename(path)] ?? []).map((f) => ({
      cls: f.cls,
      conf: f.conf,
      region: { x: f.x, y: f.y, width: 4, height: 4, data: new Uint8Array(16).fill(1) }
    }))
    return { pic, result: { found, whiteSkipped: 0 } }
  })
})
afterEach(() => {
  setAutoCensorDetector(null)
  setAutoCensorHooks({})
  closeDb()
  // Windows는 방금 쓴 파일을 잠깐 잡고 있을 수 있다 (백신 검사 등) — 몇 번 다시 해 본다
  rmSync(environment.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

async function grayWebp(): Promise<Buffer> {
  const raw = Buffer.alloc(W * H * 4)
  for (let p = 0; p < W * H; p++) raw.set([100, 110, 120, 255], p * 4)
  return sharp(raw, { raw: { width: W, height: H, channels: 4 } })
    .webp({ lossless: true })
    .toBuffer()
}

/** 씬 하나와 대표 이미지 (prompt = 보낸 요청의 긍정 프롬프트) */
async function sceneWith(preset: number, name: string, prompt: string | null): Promise<string> {
  const scene = createScene(preset, name)
  if (prompt === null) return ''
  const dir = join(environment.directory, 'images')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${name}.webp`)
  writeFileSync(file, await grayWebp())
  const payload = JSON.stringify({
    input: prompt,
    parameters: {
      negative_prompt: 'censored',
      v4_prompt: { caption: { base_caption: prompt, char_captions: [] } }
    }
  })
  getDb()
    .prepare(
      `INSERT INTO images (file_path, payload_json, kind, seed, scene_id, favorite, created_at)
       VALUES (?, ?, 'scene', 1, ?, 0, '2026-12-05 10:00:00')`
    )
    .run(file, payload, scene)
  return file
}

/** 칠한 정도 — 흰색이면 true */
async function whiteAt(file: string, x: number, y: number): Promise<boolean> {
  // 파일을 읽어 넘긴다 — 경로로 열면 Windows에서 지울 때까지 잠겨 있다
  const data = await sharp(readFileSync(file)).removeAlpha().raw().toBuffer()
  const i = (y * W + x) * 3
  return data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255
}

const autoFlag = (file: string): unknown =>
  (
    getDb()
      .prepare(
        'SELECT c.auto FROM custom_censor c JOIN images i ON i.id = c.image_id WHERE i.file_path = ?'
      )
      .get(file) as { auto: number } | undefined
  )?.auto

describe('custom: auto censor all', () => {
  it('paints tagged scenes, only flags untagged ones, and skips painted or empty scenes', async () => {
    const preset = createPreset('딸깍')
    const tagged = await sceneWith(preset, 'a', '1girl, penis censored')
    const untagged = await sceneWith(preset, 'b', '1girl, nude')
    const empty = await sceneWith(preset, 'c', '1girl, censored')
    await sceneWith(preset, 'd', null)
    const manual = await sceneWith(preset, 'e', '1girl, censored')
    plan = {
      'a.webp': [{ cls: 1, conf: 0.8, x: 4, y: 4 }],
      'b.webp': [{ cls: 2, conf: 0.5, x: 8, y: 8 }],
      'e.webp': [{ cls: 1, conf: 0.9, x: 0, y: 0 }]
    }
    // e는 사람이 먼저 칠해 둔 씬
    const maskRaw = Buffer.alloc(W * H * 4)
    maskRaw.set([255, 255, 255, 255], 0)
    const maskPng = await sharp(maskRaw, { raw: { width: W, height: H, channels: 4 } })
      .png()
      .toBuffer()
    await saveCensor(manual, maskPng.toString('base64'))

    expect(planAutoCensor(preset)).toMatchObject({
      total: 5,
      tagged: 2,
      untagged: 1,
      already: 1,
      noImage: 1,
      tags: 'censored'
    })

    const painted: number[] = []
    const progress: number[] = []
    setAutoCensorHooks({
      painted: (sceneId) => painted.push(sceneId),
      progress: (p) => progress.push(p.done)
    })
    const summary = await runAutoCensorPreset(preset)
    expect(summary).toMatchObject({
      preset: '딸깍',
      total: 5,
      painted: ['a'],
      already: 1,
      none: ['c'],
      untagged: 1,
      suspects: [{ scene: 'b', part: 'anus', conf: 0.5 }],
      failed: [],
      noImage: 1,
      canceled: false
    })
    expect(painted).toHaveLength(1)
    expect(progress.at(-1)).toBe(5)

    // a: 새 그림이 대표 이미지 — 칠 여유 3px까지 흰색, 확인 전 표시 (EXIF + DB)
    const cover = listScenes(preset).find((s) => s.name === 'a')!.thumbnailPath
    expect(cover).not.toBe(tagged)
    expect(await whiteAt(cover, 4, 4)).toBe(true)
    expect(await whiteAt(cover, 2, 2)).toBe(true) // 넓힌 자리
    expect(await whiteAt(cover, 0, 0)).toBe(false)
    expect(readFileSync(cover).includes(MARK)).toBe(true)
    expect(autoFlag(cover)).toBe(1)
    expect(await whiteAt(tagged, 4, 4)).toBe(false) // 원본은 그대로
    // b·c는 칠하지 않는다
    expect(listScenes(preset).find((s) => s.name === 'b')!.thumbnailPath).toBe(untagged)
    expect(listScenes(preset).find((s) => s.name === 'c')!.thumbnailPath).toBe(empty)

    // 다시 돌리면 a는 이미 칠한 씬
    const again = await runAutoCensorPreset(preset)
    expect(again).toMatchObject({ painted: [], already: 2 })
  })

  it('opens an auto-painted picture as not checked, and a save by hand removes the mark', async () => {
    const preset = createPreset('확인')
    await sceneWith(preset, 'a', 'censored')
    plan = { 'a.webp': [{ cls: 3, conf: 0.9, x: 6, y: 6 }] }
    await runAutoCensorPreset(preset)
    const cover = listScenes(preset)[0].thumbnailPath
    // 씬 목록에 '확인 전 자동칠' 표시
    expect(markAutoCensored(listScenes(preset))[0].autoCensor).toBe(true)
    const opened = await openCensor(cover)
    expect(opened).toMatchObject({ auto: true })
    expect(opened.maskBase64).not.toBeNull()

    // 화면의 `확인` = 지금 칠한 그대로 다시 저장 (화면은 밝기 마스크를 흰색 + 알파로 바꿔 보낸다)
    const gray = await sharp(Buffer.from(opened.maskBase64!, 'base64'))
      .extractChannel(0)
      .raw()
      .toBuffer()
    const rgba = Buffer.alloc(W * H * 4)
    for (let p = 0; p < W * H; p++) rgba.set([255, 255, 255, gray[p]], p * 4)
    const layer = await sharp(rgba, { raw: { width: W, height: H, channels: 4 } })
      .png()
      .toBuffer()
    const saved = await saveCensor(cover, layer.toString('base64'))
    expect(saved).toMatchObject({ filePath: cover, created: false })
    expect(readFileSync(cover).includes(MARK)).toBe(false)
    expect(autoFlag(cover)).toBe(0)
    expect((await openCensor(cover)).auto).toBe(false)
    expect(markAutoCensored(listScenes(preset))[0].autoCensor).toBeUndefined()
    expect(await whiteAt(cover, 6, 6)).toBe(true)
    expect(await whiteAt(cover, 0, 0)).toBe(false)
  })

  it('uses the padding setting and the target tags given', async () => {
    setSetting(AUTO_PAD_KEY, '0')
    const preset = createPreset('태그')
    await sceneWith(preset, 'a', '1girl, mosaic censoring')
    await sceneWith(preset, 'b', '1girl, censored')
    plan = {
      'a.webp': [{ cls: 1, conf: 0.6, x: 4, y: 4 }],
      'b.webp': [{ cls: 1, conf: 0.6, x: 4, y: 4 }]
    }
    const summary = await runAutoCensorPreset(preset, { tagText: 'mosaic censoring' })
    expect(summary).toMatchObject({ painted: ['a'], tags: 'mosaic censoring', untagged: 1 })
    const cover = listScenes(preset).find((s) => s.name === 'a')!.thumbnailPath
    expect(await whiteAt(cover, 4, 4)).toBe(true)
    expect(await whiteAt(cover, 3, 4)).toBe(false) // 여유 0
  })

  it('returns shapes for one picture, and asks for a model when none is set', async () => {
    const preset = createPreset('한 장')
    const file = await sceneWith(preset, 'a', 'censored')
    plan = { 'a.webp': [{ cls: 6, conf: 0.7, x: 2, y: 2 }] }
    const result = await autoCensorShapes(file, 1)
    expect(result.found).toEqual([{ part: 'testicles', conf: 0.7 }])
    expect(result.shapes).toHaveLength(1)
    expect(result.shapes[0]).toMatchObject({ x: 1, y: 1, width: 6, height: 6 })

    setAutoCensorDetector(null)
    expect(await autoCensorShapes(file)).toMatchObject({ needModel: true, shapes: [] })
    await expect(runAutoCensorPreset(preset)).rejects.toThrow()
  })
})

describe('custom: auto censor request files', () => {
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
    JSON.parse(
      readFileSync(join(watch(), name.replace('.request.json', '.result.json')), 'utf-8')
    ) as Record<string, unknown>

  it('runs auto censor on the named preset and writes the summary to the result file', async () => {
    const preset = createPreset('요청 딸깍')
    await sceneWith(preset, 'a', 'censored')
    plan = { 'a.webp': [{ cls: 1, conf: 0.9, x: 4, y: 4 }] }
    const file = request('d.request.json', { action: 'autoCensor', preset: '요청 딸깍' })
    const event = await runWatchRequest(watch(), file)
    expect(event.ok).toBe(true)
    expect(event.autoCensor).toMatchObject({ painted: ['a'] })
    expect(result(file)).toMatchObject({ autoCensor: { painted: ['a'], preset: '요청 딸깍' } })

    const missing = request('m.request.json', { action: 'autoCensor', preset: '없는 프리셋' })
    expect((await runWatchRequest(watch(), missing)).ok).toBe(false)
  })

  it('refuses a model path that is not a usable .onnx file', async () => {
    const file = request('c.request.json', { action: 'censorModel', path: 'missing.onnx' })
    const event = await runWatchRequest(watch(), file)
    expect(event.ok).toBe(false)
    expect(event.errors[0]).toContain('missing.onnx')
    expect(existsSync(join(watch(), 'c.result.json'))).toBe(true)
  })
})
