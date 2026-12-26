import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../src/main/db'
import { censorStateOf } from '../src/main/custom/censor'
import { isPresetKeepCover, keepCoverBeforeSave, pinCovers } from '../src/main/custom/keep-cover'
import { copyName, presetShort } from '../src/main/custom/scene-copy'
import { runWatchRequest } from '../src/main/custom/top-set'
import { importWatchFile } from '../src/main/custom/watch-folder'
import {
  beforeSceneImageSave,
  moveCoverPin,
  pinSceneCover,
  sceneCoverId,
  appendTags,
  createPreset,
  createScene,
  getScene,
  listPresets,
  listScenes,
  setSceneCharacters,
  setSceneImg2Img,
  setSceneMemo,
  updateScene
} from '../src/main/scenes/repo'

// [custom] 씬 복사·원래 자리·되돌리기·대표 유지·보낸 칸만 바꾸기
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {},
  shell: { trashItem: async (): Promise<void> => undefined }
}))

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-custom-copy-'))
  initDb()
})
afterEach(() => {
  closeDb()
  rmSync(environment.directory, { recursive: true, force: true })
})

let seq = 0
function addImage(
  sceneId: number,
  body: string,
  { favorite = false, created = '2026-12-01 00:00:00' } = {}
): { id: number; path: string } {
  const path = join(environment.directory, 'src', `img-${++seq}.png`)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
  const row = getDb()
    .prepare(
      `INSERT INTO images (file_path, payload_json, kind, scene_id, favorite, created_at, seed)
       VALUES (?, '{"p":1}', 'scene', ?, ?, ?, 42) RETURNING id`
    )
    .get(path, sceneId, favorite ? 1 : 0, created) as { id: number }
  return { id: row.id, path }
}

/** 칠한 그림 기록 — source = 칠하기 전 원본 */
function censored(image: { id: number; path: string }, source: string, auto = false): void {
  censorStateOf('x') // 표 만들기
  getDb()
    .prepare(
      'INSERT INTO custom_censor (image_id, file_path, source_path, mask, auto) VALUES (?, ?, ?, ?, ?)'
    )
    .run(image.id, image.path, source, Buffer.from('mask'), auto ? 1 : 0)
}

async function request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const dir = join(environment.directory, 'watch')
  mkdirSync(dir, { recursive: true })
  const name = `r${++seq}.request.json`
  writeFileSync(join(dir, name), JSON.stringify(body))
  await runWatchRequest(dir, name, { trash: async () => undefined })
  return JSON.parse(
    readFileSync(join(dir, name.replace('.request.json', '.result.json')), 'utf8')
  ) as Record<string, unknown>
}

const presetId = (name: string): number => listPresets().find((p) => p.name === name)!.id
const sceneByName = (preset: string, name: string): ReturnType<typeof listScenes>[number] =>
  listScenes(presetId(preset)).find((s) => s.name === name)!
const imagesOf = (sceneId: number): { id: number; file_path: string; favorite: number }[] =>
  getDb()
    .prepare(
      'SELECT id, file_path, favorite, created_at, seed, payload_json FROM images WHERE scene_id = ? ORDER BY id'
    )
    .all(sceneId) as { id: number; file_path: string; favorite: number }[]

describe('custom: scene copy', () => {
  it('builds copy names from the preset and scene', () => {
    expect(presetShort('주루마블_한서진_N1_1')).toBe('한서진_N1_1')
    expect(presetShort('기본')).toBe('기본')
    expect(copyName('{presetShort}_{scene}', '주루마블_한서진_N1_1', '195')).toBe('한서진_N1_1_195')
    expect(copyName('{preset}-{scene}', '주루마블_P3_1', '34')).toBe('주루마블_P3_1-34')
  })

  it('copies scenes with images, censor records and origin, and skips names already there', async () => {
    const a = createPreset('주루마블_한서진_N1_1')
    const b = createPreset('주루마블_백설아_N1_1')
    const a38 = createScene(a, '38')
    const a37 = createScene(a, '37')
    const b38 = createScene(b, '38')
    updateScene(a38, {
      prompt: 'girl, hand',
      negativePrompt: 'bad hands',
      width: 832,
      height: 1216
    })
    setSceneMemo(a38, '손 찐빠')
    setSceneCharacters(a38, [{ prompt: 'a', negativePrompt: '', x: 0.5, y: 0.5 }])
    setSceneImg2Img(a38, { source: '37', strength: 0.5, noise: 0 })
    updateScene(b38, { prompt: 'other' })
    const raw = addImage(a38, 'raw', { created: '2026-12-02 00:00:00' })
    const paint = addImage(a38, 'painted', { created: '2026-12-02 00:00:00' })
    censored(paint, raw.path, true)
    addImage(b38, 'b-cover')
    addImage(a37, 'a37')

    const result = await request({
      action: 'copyScenes',
      to: '주루마블_찐빠수정_1',
      items: [
        { preset: '주루마블_한서진_N1_1', scenes: ['38', '없음'] },
        { preset: '주루마블_백설아_N1_1', scenes: ['38'] }
      ]
    })
    const copied = result.copied as Record<string, unknown>
    expect(copied).toMatchObject({
      to: '주루마블_찐빠수정_1',
      created: true,
      images: 'all',
      imageCount: 3,
      missing: ['주루마블_한서진_N1_1 없음'],
      exists: []
    })
    expect(copied.scenes).toEqual([
      { from: { preset: '주루마블_한서진_N1_1', scene: '38' }, to: '한서진_N1_1_38', images: 2 },
      { from: { preset: '주루마블_백설아_N1_1', scene: '38' }, to: '백설아_N1_1_38', images: 1 }
    ])

    const copy = sceneByName('주루마블_찐빠수정_1', '한서진_N1_1_38')
    expect(copy).toMatchObject({
      prompt: 'girl, hand',
      negativePrompt: 'bad hands',
      memo: '손 찐빠',
      origin: { preset: '주루마블_한서진_N1_1', scene: '38' },
      imageCount: 2
    })
    expect(copy.characters).toEqual([{ prompt: 'a', negativePrompt: '', x: 0.5, y: 0.5 }])
    // i2i가 같은 프리셋의 37번을 가리키면, 다른 프리셋에서는 그 씬의 대표 그림 경로로 바꾼다
    expect(copy.img2img?.source).toMatch(/img-\d+\.png$/)
    const images = imagesOf(copy.id) as unknown as {
      file_path: string
      created_at: string
      seed: number
      payload_json: string
    }[]
    expect(images.map((i) => readFileSync(i.file_path, 'utf8'))).toEqual(['raw', 'painted'])
    expect(images[0].file_path).toContain(join('주루마블_찐빠수정_1', '한서진_N1_1_38'))
    expect(images.map((i) => i.created_at)).toEqual(['2026-12-02 00:00:00', '2026-12-02 00:00:00'])
    expect(images[0]).toMatchObject({ seed: 42, payload_json: '{"p":1}' })
    // 칠한 기록 — 원본도 같이 복사했으니 원본 경로가 복사본 쪽으로
    const record = getDb()
      .prepare('SELECT * FROM custom_censor WHERE file_path = ?')
      .get(images[1].file_path) as { source_path: string; auto: number }
    expect(record).toMatchObject({ source_path: images[0].file_path, auto: 1 })
    expect(censorStateOf(images[1].file_path)).toBe('auto')
    // 원본은 그대로
    expect(imagesOf(a38)).toHaveLength(2)
    expect(getScene(a38)?.origin).toBeUndefined()

    const again = await request({
      action: 'copyScenes',
      to: '주루마블_찐빠수정_1',
      items: [{ preset: '주루마블_한서진_N1_1', scenes: ['38'] }]
    })
    expect(again.copied).toMatchObject({ created: false, scenes: [], exists: ['한서진_N1_1_38'] })
    expect(listScenes(presetId('주루마블_찐빠수정_1'))).toHaveLength(2)
  })

  it('copies only the cover or the latest image when asked', async () => {
    const a = createPreset('주루마블_P3_1')
    const s = createScene(a, '34')
    addImage(s, 'old')
    addImage(s, 'fav', { favorite: true })
    addImage(s, 'new')
    await request({
      action: 'copyScenes',
      to: '표지',
      images: 'cover',
      items: [{ preset: '주루마블_P3_1', scenes: ['34'] }]
    })
    await request({
      action: 'copyScenes',
      to: '최신',
      images: 'latest',
      name: '{preset}-{scene}',
      items: [{ preset: '주루마블_P3_1', scenes: [34] }]
    })
    const cover = imagesOf(sceneByName('표지', 'P3_1_34').id)
    expect(cover.map((i) => readFileSync(i.file_path, 'utf8'))).toEqual(['fav'])
    expect(cover[0].favorite).toBe(1)
    const latest = imagesOf(sceneByName('최신', '주루마블_P3_1-34').id)
    expect(latest.map((i) => readFileSync(i.file_path, 'utf8'))).toEqual(['new'])
  })

  it('does not create the target preset when no scene was found', async () => {
    const result = await request({
      action: 'copyScenes',
      to: '빈',
      items: [{ preset: '없는 프리셋', scenes: ['1'] }]
    })
    expect(result.ok).toBe(false)
    expect(listPresets().some((p) => p.name === '빈')).toBe(false)
  })

  it('exports a copy preset by origin', async () => {
    const a = createPreset('주루마블_백설아_D1_1')
    const s = createScene(a, '166')
    addImage(s, 'cover')
    await request({
      action: 'copyScenes',
      to: 'fix',
      items: [{ preset: '주루마블_백설아_D1_1', scenes: ['166'] }]
    })
    const plain = createScene(presetId('fix'), '따로')
    addImage(plain, 'plain')
    const out = join(environment.directory, 'out')
    const result = await request({
      action: 'exportTopSet',
      preset: 'fix',
      to: out,
      byOrigin: true,
      format: 'original'
    })
    expect(result.ok).toBe(true)
    expect(readFileSync(join(out, '주루마블_백설아_D1_1', '166.png'), 'utf8')).toBe('cover')
    expect(readFileSync(join(out, '따로.png'), 'utf8')).toBe('plain')
  })

  it('pushes the copy cover back to the origin scene and rewrites it on a second push', async () => {
    const a = createPreset('주루마블_정아현_N1_1')
    const s = createScene(a, '31')
    listScenes(a) // 대표 고정 표를 먼저 만든다 (옛 즐겨찾기 대표 옮기기가 이 시험에 끼지 않게)
    addImage(s, 'raw', { favorite: true })
    addImage(s, 'regen')
    await request({
      action: 'copyScenes',
      to: 'fix',
      items: [{ preset: '주루마블_정아현_N1_1', scenes: ['31'] }]
    })
    const copy = sceneByName('fix', '정아현_N1_1_31')
    // 복사본에서 검열한 그림
    const painted = addImage(copy.id, 'painted-1')
    censored(painted, imagesOf(copy.id)[1].file_path)

    const first = await request({
      action: 'pushBackToOrigin',
      preset: 'fix',
      scenes: ['정아현_N1_1_31']
    })
    const pushed = first.pushedBack as { scenes: { updated: boolean; cover: boolean }[] }
    expect(pushed.scenes).toMatchObject([
      {
        scene: '정아현_N1_1_31',
        origin: { preset: '주루마블_정아현_N1_1', scene: '31' },
        cover: true,
        updated: false
      }
    ])
    const origin = imagesOf(s)
    expect(origin).toHaveLength(3)
    const placed = origin[2]
    expect(readFileSync(placed.file_path, 'utf8')).toBe('painted-1')
    expect(origin.map((i) => i.favorite)).toEqual([1, 0, 0]) // 즐겨찾기는 건드리지 않는다
    expect(sceneByName('주루마블_정아현_N1_1', '31').thumbnailPath).toBe(placed.file_path)
    expect(censorStateOf(placed.file_path)).toBe('manual')

    // 다시 칠해 같은 그림 파일을 고쳐 쓴 뒤 다시 보낸다 — 새로 넣지 않는다
    writeFileSync(painted.path, 'painted-2')
    const second = await request({ action: 'pushBackToOrigin', preset: 'fix' })
    expect((second.pushedBack as { scenes: { updated: boolean }[] }).scenes[0].updated).toBe(true)
    expect(imagesOf(s)).toHaveLength(3)
    expect(readFileSync(placed.file_path, 'utf8')).toBe('painted-2')
  })

  it('reports scenes that are not copies', async () => {
    const a = createPreset('그냥')
    createScene(a, '1')
    const result = await request({ action: 'pushBackToOrigin', preset: '그냥', scenes: ['1'] })
    expect(result.pushedBack).toMatchObject({ scenes: [], noOrigin: ['1'] })
  })
})

describe('custom: keep cover', () => {
  it('pins the current cover so a new image goes to the back', async () => {
    const a = createPreset('검열끝')
    const s = createScene(a, '1')
    const empty = createScene(a, '2')
    addImage(s, 'censored')
    expect(pinCovers([s, empty])).toEqual([s])
    addImage(s, 'regen')
    expect(readFileSync(sceneByName('검열끝', '1').thumbnailPath, 'utf8')).toBe('censored')
    // 이미 즐겨찾기가 있으면 그대로
    expect(pinCovers([s])).toEqual([])
  })

  it('keeps covers by preset default before saving, set by request', async () => {
    const a = createPreset('기본값')
    const s = createScene(a, '1')
    addImage(s, 'censored')
    const on = await request({ action: 'keepCover', preset: '기본값', enabled: true })
    expect(on.keepCover).toEqual({ preset: '기본값', enabled: true })
    expect(isPresetKeepCover(a)).toBe(true)
    keepCoverBeforeSave({ id: s, presetId: a })
    addImage(s, 'regen')
    expect(readFileSync(sceneByName('기본값', '1').thumbnailPath, 'utf8')).toBe('censored')
    await request({ action: 'keepCover', preset: '기본값', enabled: false })
    expect(isPresetKeepCover(a)).toBe(false)
  })

  it('pins covers now for listed scenes', async () => {
    const a = createPreset('지금')
    const s = createScene(a, '1')
    createScene(a, '2')
    addImage(s, 'x')
    const result = await request({ action: 'keepCover', preset: '지금', scenes: ['1', '2', '3'] })
    expect(result.keepCover).toEqual({ preset: '지금', pinned: ['1'] })
    expect(result.errors).toHaveLength(1)
  })

  it('pins covers from a scene JSON with keepCover', () => {
    const a = createPreset('불러오기')
    const s = createScene(a, '1')
    updateScene(s, { prompt: 'old' })
    addImage(s, 'censored')
    const dir = join(environment.directory, 'watch')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'k.json'),
      JSON.stringify({
        preset: '불러오기',
        keepCover: true,
        scenes: [{ name: '1', prompt: 'new' }]
      })
    )
    const event = importWatchFile(dir, 'k.json')
    expect(event).toMatchObject({ ok: true, updated: 1, keptCovers: 1 })
    addImage(s, 'regen')
    expect(readFileSync(sceneByName('불러오기', '1').thumbnailPath, 'utf8')).toBe('censored')
  })
})

describe('custom: patch import', () => {
  it('appends tags without duplicates', () => {
    expect(appendTags('a, b', 'B, c,  d ')).toBe('a, b, c, d')
    expect(appendTags('a, b, ', 'c')).toBe('a, b, c')
    expect(appendTags('', 'c')).toBe('c')
    expect(appendTags('a', 'a')).toBe('a')
    expect(appendTags('a', undefined)).toBe('a')
  })

  it('changes only the sent fields in patch mode', () => {
    const a = createPreset('패치')
    const s = createScene(a, '1')
    updateScene(s, { prompt: 'girl, smile', negativePrompt: 'lowres', width: 1216, height: 832 })
    const dir = join(environment.directory, 'watch')
    mkdirSync(dir, { recursive: true })
    const load = (body: unknown): ReturnType<typeof importWatchFile> => {
      writeFileSync(join(dir, 'p.json'), JSON.stringify(body))
      return importWatchFile(dir, 'p.json')
    }
    // patch 없이 네거티브만 보내면 그대로 (지금 동작)
    expect(load({ preset: '패치', scenes: [{ name: '1', negativePrompt: 'x' }] })).toMatchObject({
      updated: 0
    })
    expect(
      load({ preset: '패치', mode: 'patch', scenes: [{ name: '1', negativePrompt: 'bad hands' }] })
    ).toMatchObject({ updated: 1 })
    expect(getScene(s)).toMatchObject({
      prompt: 'girl, smile',
      negativePrompt: 'bad hands',
      width: 1216,
      height: 832,
      pending: true
    })
    expect(
      load({
        preset: '패치',
        scenes: [{ name: '1', negativeAppend: 'bad hands, extra fingers', promptAppend: 'blush' }]
      })
    ).toMatchObject({ updated: 1 })
    expect(getScene(s)).toMatchObject({
      prompt: 'girl, smile, blush',
      negativePrompt: 'bad hands, extra fingers'
    })
    // 같은 태그를 또 붙이면 바뀐 것이 없다
    expect(
      load({ preset: '패치', scenes: [{ name: '1', negativeAppend: 'extra fingers' }] })
    ).toMatchObject({ updated: 0, unchanged: 1 })
    // 없는 씬은 prompt가 있으면 새로 만들고, 없으면 건너뛴다
    expect(
      load({
        preset: '패치',
        mode: 'patch',
        scenes: [
          { name: '2', prompt: 'new', negativeAppend: 'lowres' },
          { name: '3', negativePrompt: 'x' }
        ]
      })
    ).toMatchObject({ added: 1, skipped: 1 })
    expect(sceneByName('패치', '2')).toMatchObject({ prompt: 'new', negativePrompt: 'lowres' })
    expect(existsSync(dir)).toBe(true)
  })
})

describe('custom: cover = pinned image, otherwise the newest', () => {
  const coverBody = (preset: string, scene: string): string =>
    readFileSync(sceneByName(preset, scene).thumbnailPath, 'utf8')

  it('ignores favorites and follows the newest image', () => {
    const a = createPreset('최신')
    const s = createScene(a, '1')
    listScenes(a)
    addImage(s, 'fav', { favorite: true })
    addImage(s, 'new')
    expect(coverBody('최신', '1')).toBe('new')
  })

  it('moves an old favorite cover to a pin once and lets the next new image replace it', () => {
    const a = createPreset('옛판')
    const s = createScene(a, '1')
    addImage(s, 'fav', { favorite: true })
    addImage(s, 'later')
    // 표를 처음 만들 때 옛 대표(즐겨찾기)를 고정으로 옮긴다
    expect(coverBody('옛판', '1')).toBe('fav')
    beforeSceneImageSave({ id: s, presetId: a })
    addImage(s, 'regen')
    expect(coverBody('옛판', '1')).toBe('regen')
  })

  it('releases a setCover pin on the next generation but keeps a keepCover pin', async () => {
    const a = createPreset('고정')
    const once = createScene(a, '1')
    const kept = createScene(a, '2')
    listScenes(a)
    addImage(once, 'a1')
    addImage(once, 'a2')
    addImage(kept, 'b1')
    const set = await request({
      action: 'setCover',
      preset: '고정',
      covers: { '1': 'img-' + (seq - 2) }
    })
    expect((set.covers as { set: unknown[] }).set).toHaveLength(1)
    expect(coverBody('고정', '1')).toBe('a1')
    expect(pinCovers([kept])).toEqual([kept])
    for (const id of [once, kept]) beforeSceneImageSave({ id, presetId: a })
    addImage(once, 'a3')
    addImage(kept, 'b2')
    expect(coverBody('고정', '1')).toBe('a3')
    expect(coverBody('고정', '2')).toBe('b1')
    expect(sceneByName('고정', '2').hasFavorite).toBe(true)
    // keepCover pin:false → 최신이 대표
    const off = await request({ action: 'keepCover', preset: '고정', pin: false, scenes: ['2'] })
    expect(off.keepCover).toEqual({ preset: '고정', unpinned: ['2'] })
    expect(coverBody('고정', '2')).toBe('b2')
  })

  it('moves a pin to the censored copy', () => {
    const a = createPreset('칠')
    const s = createScene(a, '1')
    listScenes(a)
    const raw = addImage(s, 'raw')
    addImage(s, 'other')
    pinSceneCover(s, raw.id)
    const painted = addImage(s, 'painted')
    moveCoverPin(raw.id, painted.id)
    expect(sceneCoverId(s)).toBe(painted.id)
  })

  it('clears favorites and pins in several presets so the newest image is the cover', async () => {
    const a = createPreset('주루마블_여캐플검열_1')
    const b = createPreset('주루마블_다른_1')
    const a1 = createScene(a, '1')
    const a2 = createScene(a, '2')
    const b1 = createScene(b, '5')
    listScenes(a)
    addImage(a1, 'x', { favorite: true })
    addImage(a1, 'y')
    pinSceneCover(a1, imagesOf(a1)[0].id, true)
    addImage(a2, 'plain')
    addImage(b1, 'f', { favorite: true })
    const result = await request({
      action: 'clearFavorites',
      presets: ['주루마블_여캐플검열_1', '주루마블_다른_1']
    })
    expect(result.unfavorited).toEqual([
      { preset: '주루마블_여캐플검열_1', scenes: ['1'], images: 1, unpinned: 1 },
      { preset: '주루마블_다른_1', scenes: ['5'], images: 1, unpinned: 0 }
    ])
    expect(coverBody('주루마블_여캐플검열_1', '1')).toBe('y')
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM images WHERE favorite = 1').get()).toEqual({
      c: 0
    })
    // 범위만
    addImage(a2, 'fav2', { favorite: true })
    const ranged = await request({
      action: 'clearFavorites',
      preset: '주루마블_여캐플검열_1',
      range: '2'
    })
    expect(ranged.unfavorited).toEqual([
      { preset: '주루마블_여캐플검열_1', scenes: ['2'], images: 1, unpinned: 0 }
    ])
  })
})
