import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveI2iFile,
  sceneCharacterRefTypes,
  sceneCharacterRefs,
  withSceneCharacters,
  withSceneImg2Img
} from '../src/main/custom/scene-i2i'
import { closeDb, getDb, initDb } from '../src/main/db'
import {
  parseCharacterReference,
  parseCharacters,
  parseImg2Img,
  parseSceneImport
} from '../src/main/scenes/import-formats'
import {
  applyImportedScenes,
  createPreset,
  getSceneCharacters,
  getSceneImg2Img,
  listScenes,
  setSceneTransparent
} from '../src/main/scenes/repo'
import sharp from '../src/main/sharp'
import type { GenerationRequest } from '../src/shared/types'

// [custom] 씬별 i2i: 씬 JSON의 img2img 칸으로 원본 그림(경로·씬 번호)을 정하면 그 그림으로 i2i 요청을 만든다
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {},
  shell: { trashItem: async () => undefined }
}))

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-custom-i2i-'))
  initDb()
})
afterEach(() => {
  closeDb()
  rmSync(environment.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

const idle = (): { state: null; parallel: boolean } => ({ state: null, parallel: false })

async function picture(name: string, w: number, h: number): Promise<string> {
  const dir = join(environment.directory, 'pics')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(
    path,
    await sharp({
      create: { width: w, height: h, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } }
    })
      .webp({ lossless: true })
      .toBuffer()
  )
  return path
}

function addImage(sceneId: number, path: string, favorite = 0): void {
  getDb()
    .prepare(
      `INSERT INTO images (file_path, payload_json, kind, seed, scene_id, favorite, created_at)
       VALUES (?, '{}', 'scene', 1, ?, ?, datetime('now'))`
    )
    .run(path, sceneId, favorite)
}

const request = (sceneId: number): GenerationRequest =>
  ({
    prompt: 'x',
    negativePrompt: '',
    width: 832,
    height: 1216,
    seed: 5,
    sceneId
  }) as unknown as GenerationRequest

const json = (scenes: unknown[]): string => JSON.stringify({ version: 1, scenes })

describe('custom: scene img2img field', () => {
  it('reads source, strength and noise with defaults, limits and off', () => {
    expect(parseImg2Img({ source: '101' })).toEqual({ source: '101', strength: 0.5, noise: 0 })
    expect(parseImg2Img({ source: 101, strength: 0.456, noise: 0.1 })).toEqual({
      source: '101',
      strength: 0.46,
      noise: 0.1
    })
    expect(parseImg2Img({ source: 'F:\\a\\b.png', strength: 2, noise: -1 })).toEqual({
      source: 'F:\\a\\b.png',
      strength: 0.99,
      noise: 0
    })
    expect(parseImg2Img(null)).toBeNull()
    expect(parseImg2Img(false)).toBeNull()
    expect(parseImg2Img(undefined)).toBeUndefined()
    expect(parseImg2Img({ source: ' ' })).toBeUndefined()
    const scenes = parseSceneImport(
      json([
        { name: '102', prompt: 'a', img2img: { source: '101', strength: 0.4 } },
        { name: '103', prompt: 'b' }
      ])
    )
    expect(scenes?.[0].img2img).toEqual({ source: '101', strength: 0.4, noise: 0 })
    expect(scenes?.[1]).not.toHaveProperty('img2img')
  })

  it('stores the setting, marks changed scenes for generation and turns it off with null', () => {
    const preset = createPreset('춤')
    const first = applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          { name: '101', prompt: 'a' },
          { name: '102', prompt: 'b', img2img: { source: '101', strength: 0.5, noise: 0 } }
        ])
      )!
    )
    expect(first.added).toBe(2)
    const s102 = listScenes(preset).find((s) => s.name === '102')!
    expect(s102.img2img).toEqual({ source: '101', strength: 0.5, noise: 0 })
    expect(listScenes(preset).find((s) => s.name === '101')!.img2img).toBeUndefined()

    // 같은 JSON 다시 — 바뀐 게 없다
    const same = applyImportedScenes(
      preset,
      parseSceneImport(
        json([{ name: '102', prompt: 'b', img2img: { source: '101', strength: 0.5 } }])
      )!
    )
    expect(same.sceneIds).toEqual([])
    // 칸이 없으면 그대로
    applyImportedScenes(preset, parseSceneImport(json([{ name: '102', prompt: 'b' }]))!)
    expect(getSceneImg2Img(s102.id)).not.toBeNull()
    // 강도만 바뀌면 다시 뽑을 씬
    const changed = applyImportedScenes(
      preset,
      parseSceneImport(
        json([{ name: '102', prompt: 'b', img2img: { source: '101', strength: 0.3 } }])
      )!
    )
    expect(changed.sceneIds).toEqual([s102.id])
    // 메모만 적은 줄로도 끌 수 있다
    const off = applyImportedScenes(
      preset,
      parseSceneImport(json([{ name: '102', img2img: null }]))!
    )
    expect(off.sceneIds).toEqual([s102.id])
    expect(getSceneImg2Img(s102.id)).toBeNull()
  })
})

describe('custom: scene img2img request', () => {
  it('uses the cover of the source scene and its size', async () => {
    const preset = createPreset('춤')
    applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          { name: '101', prompt: 'a' },
          { name: '102', prompt: 'b', img2img: { source: '101', strength: 0.45, noise: 0.05 } }
        ])
      )!
    )
    const [s101, s102] = listScenes(preset)
    // 대표 = 고정이 없으면 가장 최근 그림 (즐겨찾기는 대표와 상관없음)
    addImage(s101.id, await picture('old.webp', 64, 96), 1)
    addImage(s101.id, await picture('new.webp', 128, 64))
    const { request: out } = await withSceneImg2Img(request(s102.id), idle)
    expect(out.source?.strength).toBe(0.45)
    expect(out.source?.noise).toBe(0.05)
    expect([out.width, out.height]).toEqual([128, 64])
    const meta = await sharp(Buffer.from(out.source!.imageBase64, 'base64')).metadata()
    expect([meta.format, meta.width, meta.height]).toEqual(['png', 128, 64])

    // i2i 칸이 없는 씬·이미 원본을 고른 요청은 그대로
    expect((await withSceneImg2Img(request(s101.id), idle)).request).toEqual(request(s101.id))
    const chosen = { ...request(s102.id), source: { imageBase64: 'x', strength: 0.7, noise: 0 } }
    expect((await withSceneImg2Img(chosen, idle)).request).toBe(chosen)
  })

  it('uses a file path source and reports missing sources', async () => {
    const preset = createPreset('춤')
    const file = await picture('frame1.webp', 96, 64)
    applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          { name: '201', prompt: 'a', img2img: { source: file } },
          {
            name: '202',
            prompt: 'b',
            img2img: { source: join(environment.directory, 'none.png') }
          },
          { name: '203', prompt: 'c', img2img: { source: '없는씬' } },
          { name: '204', prompt: 'd', img2img: { source: '205' } },
          { name: '205', prompt: 'e' }
        ])
      )!
    )
    const [a, b, c, d] = listScenes(preset)
    expect((await withSceneImg2Img(request(a.id), idle)).request.width).toBe(96)
    await expect(withSceneImg2Img(request(b.id), idle)).rejects.toThrow(/none\.png/)
    await expect(withSceneImg2Img(request(c.id), idle)).rejects.toThrow(/없는씬/)
    // 205는 그림이 없고 뽑는 중도 아니다
    await expect(withSceneImg2Img(request(d.id), idle)).rejects.toThrow(/205/)
  })

  it('waits while the source scene is being generated', async () => {
    const preset = createPreset('춤')
    applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          { name: '101', prompt: 'a' },
          { name: '102', prompt: 'b', img2img: { source: '101' } }
        ])
      )!
    )
    const [s101] = listScenes(preset)
    const file = await picture('later.webp', 64, 64)
    let calls = 0
    const generating = (): { state: 'generating'; parallel: boolean } => {
      calls++
      if (calls === 2) addImage(s101.id, file) // 두 번째 확인 뒤 그림이 생긴다
      return { state: 'generating', parallel: false }
    }
    await expect(
      resolveI2iFile(preset, { source: '101', strength: 0.5, noise: 0 }, generating, undefined, 5)
    ).resolves.toBe(file)
    // 기다리는 항목만 있고 한 장씩이면 기다리지 않는다 (그 항목이 이 요청 뒤라 끝나지 않는다)
    const other = createPreset('다른')
    applyImportedScenes(other, parseSceneImport(json([{ name: '1', prompt: 'a' }]))!)
    await expect(
      resolveI2iFile(
        other,
        { source: '1', strength: 0.5, noise: 0 },
        () => ({ state: 'pending', parallel: false }),
        undefined,
        5
      )
    ).rejects.toThrow(/1/)
  })
})

describe('custom: scene inpaint mask', () => {
  it('reads the mask path, allows strength 1 with a mask and stores it as a change', () => {
    expect(parseImg2Img({ source: '1', mask: 'F:\\m.png', strength: 1 })).toEqual({
      source: '1',
      strength: 1,
      noise: 0,
      mask: 'F:\\m.png'
    })
    expect(parseImg2Img({ source: '1', strength: 1 })?.strength).toBe(0.99)
    const preset = createPreset('춤')
    applyImportedScenes(
      preset,
      parseSceneImport(json([{ name: 'D2', prompt: 'a', img2img: { source: '1' } }]))!
    )
    const [d2] = listScenes(preset)
    const masked = applyImportedScenes(
      preset,
      parseSceneImport(
        json([{ name: 'D2', prompt: 'a', img2img: { source: '1', mask: 'F:\\m.png' } }])
      )!
    )
    expect(masked.sceneIds).toEqual([d2.id])
    expect(listScenes(preset)[0].img2img?.mask).toBe('F:\\m.png')
  })

  it('sends the mask with the source, stretches a wrong-size mask and keeps alpha for transparent scenes', async () => {
    const preset = createPreset('춤')
    const src = await picture('d1.webp', 64, 96)
    const dir = join(environment.directory, 'pics')
    const maskPath = join(dir, 'mask.png')
    writeFileSync(
      maskPath,
      await sharp({ create: { width: 32, height: 48, channels: 3, background: '#000' } })
        .composite([
          {
            input: await sharp({
              create: { width: 16, height: 16, channels: 3, background: '#fff' }
            })
              .png()
              .toBuffer(),
            left: 0,
            top: 0
          }
        ])
        .png()
        .toBuffer()
    )
    applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          { name: 'D2', prompt: 'a', img2img: { source: src, mask: maskPath, strength: 1 } },
          { name: 'D3', prompt: 'b', img2img: { source: src, mask: join(dir, 'none.png') } }
        ])
      )!
    )
    const [d2, d3] = listScenes(preset)
    const out = await withSceneImg2Img(request(d2.id), idle)
    expect(out.request.source?.strength).toBe(1)
    expect(out.warning).toMatch(/32×48/)
    const mask = await sharp(Buffer.from(out.request.source!.maskBase64!, 'base64'))
      .raw()
      .toBuffer({ resolveWithObject: true })
    expect([mask.info.width, mask.info.height]).toEqual([64, 96])
    expect(mask.data[0]).toBeGreaterThan(200) // 왼쪽 위 = 흰색 (다시 그릴 곳)
    expect(mask.data[(95 * 64 + 63) * mask.info.channels]).toBeLessThan(50)
    await expect(withSceneImg2Img(request(d3.id), idle)).rejects.toThrow(/none\.png/)

    // 투명 배경 씬은 원본의 투명을 살린다
    const clear = join(dir, 'clear.png')
    writeFileSync(
      clear,
      await sharp({
        create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
      })
        .png()
        .toBuffer()
    )
    applyImportedScenes(
      preset,
      parseSceneImport(json([{ name: 'T', prompt: 'c', img2img: { source: clear } }]))!
    )
    const t = listScenes(preset).find((s) => s.name === 'T')!
    const opaque = await withSceneImg2Img(request(t.id), idle)
    expect(
      (await sharp(Buffer.from(opaque.request.source!.imageBase64, 'base64')).metadata()).hasAlpha
    ).toBe(false)
    setSceneTransparent(t.id, true)
    const kept = await withSceneImg2Img(request(t.id), idle)
    expect(
      (await sharp(Buffer.from(kept.request.source!.imageBase64, 'base64')).metadata()).hasAlpha
    ).toBe(true)
  })
})

describe('custom: scene characters', () => {
  it('reads characters with positions, drops empty ones and limits to six', () => {
    expect(
      parseCharacters([
        { prompt: ' girl, white hair ', negativePrompt: 'fingering', x: 0.3, y: 0.5 },
        { prompt: 'girl, black hair', x: 1.4 },
        { prompt: '' },
        'x'
      ])
    ).toEqual([
      { prompt: 'girl, white hair', negativePrompt: 'fingering', x: 0.3, y: 0.5 },
      { prompt: 'girl, black hair', negativePrompt: '' }
    ])
    expect(parseCharacters(null)).toEqual([])
    expect(parseCharacters(undefined)).toBeUndefined()
    expect(
      parseCharacters(Array.from({ length: 8 }, (_, i) => ({ prompt: `p${i}` })))
    ).toHaveLength(6)
    expect(parseCharacters([{ prompt: 'a', x: 0.1234, y: -1 }])).toEqual([
      { prompt: 'a', negativePrompt: '', x: 0.123, y: 0 }
    ])
  })

  it('stores characters per scene, marks changes and turns them off', () => {
    const preset = createPreset('3P')
    const chars = [
      { prompt: 'girl, white hair', negativePrompt: 'fingering', x: 0.3, y: 0.5 },
      { prompt: 'girl, black hair', negativePrompt: 'vaginal', x: 0.7, y: 0.5 },
      { prompt: '1boy', negativePrompt: '', x: 0.5, y: 0.9 }
    ]
    applyImportedScenes(
      preset,
      parseSceneImport(json([{ name: '58', prompt: 'a', characters: chars }]))!
    )
    const [s58] = listScenes(preset)
    expect(s58.characters).toEqual(chars)
    expect(
      applyImportedScenes(
        preset,
        parseSceneImport(json([{ name: '58', prompt: 'a', characters: chars }]))!
      ).sceneIds
    ).toEqual([])
    expect(
      applyImportedScenes(preset, parseSceneImport(json([{ name: '58', prompt: 'a' }]))!).sceneIds
    ).toEqual([])
    expect(getSceneCharacters(s58.id)).toHaveLength(3)
    const moved = applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          { name: '58', prompt: 'a', characters: [{ ...chars[0], x: 0.1 }, chars[1], chars[2]] }
        ])
      )!
    )
    expect(moved.sceneIds).toEqual([s58.id])
    expect(
      applyImportedScenes(preset, parseSceneImport(json([{ name: '58', characters: [] }]))!)
        .sceneIds
    ).toEqual([s58.id])
    expect(getSceneCharacters(s58.id)).toEqual([])
    expect(listScenes(preset)[0].characters).toBeUndefined()
  })

  it('sends the scene characters instead of the sidebar ones, with positions when given', () => {
    const preset = createPreset('3P')
    applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          {
            name: '58',
            prompt: 'a',
            characters: [{ prompt: 'A', x: 0.3, y: 0.5 }, { prompt: 'B' }]
          },
          { name: '59', prompt: 'b', characters: [{ prompt: 'A' }, { prompt: 'B' }] },
          { name: '60', prompt: 'c' }
        ])
      )!
    )
    const [s58, s59, s60] = listScenes(preset)
    const sidebar = {
      ...request(s58.id),
      characterPrompts: [{ prompt: 'sidebar', negativePrompt: '', enabled: true }],
      useCoords: false
    } as GenerationRequest
    const a = withSceneCharacters(sidebar)
    expect(a.characterPrompts).toEqual([
      { prompt: 'A', negativePrompt: '', enabled: true, center: { x: 0.3, y: 0.5 } },
      { prompt: 'B', negativePrompt: '', enabled: true }
    ])
    expect(a.useCoords).toBe(true)
    expect(withSceneCharacters({ ...sidebar, sceneId: s59.id }).useCoords).toBe(false)
    expect(withSceneCharacters({ ...sidebar, sceneId: s60.id })).toEqual({
      ...sidebar,
      sceneId: s60.id
    })
  })
})

describe('custom: per-character references (experiment)', () => {
  it('reads a character reference and keeps it through import', () => {
    expect(
      parseCharacterReference({
        image: ' F:\\a.png ',
        strength: 9,
        fidelity: 0.5,
        bind: false,
        type: 'nope'
      })
    ).toEqual({
      image: 'F:\\a.png',
      strength: 5,
      fidelity: 0.5,
      bind: false
    })
    expect(parseCharacterReference({ type: 'character' })).toBeUndefined()
    expect(
      parseCharacters([{ prompt: 'A', reference: { image: '/a.png', type: 'costume' } }])
    ).toEqual([
      { prompt: 'A', negativePrompt: '', reference: { image: '/a.png', type: 'costume' } }
    ])
  })

  it('sends only the scene character references, bound to their character, and counts them', async () => {
    const preset = createPreset('4P')
    const a = await picture('a.webp', 64, 64)
    const b = await picture('b.webp', 64, 64)
    applyImportedScenes(
      preset,
      parseSceneImport(
        json([
          {
            name: '1',
            prompt: 'p',
            characters: [
              { prompt: 'A', x: 0.3, y: 0.5, reference: { image: a } },
              { prompt: 'B' },
              { prompt: 'C', reference: { image: b, strength: 0.6, bind: false } }
            ]
          },
          { name: '2', prompt: 'q', characters: [{ prompt: 'A' }] },
          {
            name: '3',
            prompt: 'r',
            characters: [
              { prompt: 'A', reference: { image: join(environment.directory, 'none.png') } }
            ]
          }
        ])
      )!
    )
    const [s1, s2, s3] = listScenes(preset)
    const refs = await sceneCharacterRefs(s1.id, 'nai-diffusion-5-full', false)
    expect(refs?.map((r) => [r.referenceType, r.strength, r.bindTo])).toEqual([
      ['character', 1, 0],
      ['character', 0.6, undefined]
    ])
    expect(refs?.every((r) => typeof r.imageBase64 === 'string' && r.imageBase64.length > 0)).toBe(
      true
    )
    expect(sceneCharacterRefTypes(s1.id)).toEqual(['character', 'character'])
    // 인물별 레퍼런스가 없는 씬은 사이드바 레퍼런스 그대로 (null)
    expect(await sceneCharacterRefs(s2.id, 'nai-diffusion-5-full', false)).toBeNull()
    expect(sceneCharacterRefTypes(s2.id)).toBeNull()
    // V5 인페인트는 레퍼런스를 안 보낸다
    expect(await sceneCharacterRefs(s1.id, 'nai-diffusion-5-full', true)).toEqual([])
    await expect(sceneCharacterRefs(s3.id, 'nai-diffusion-5-full', false)).rejects.toThrow(
      /none\.png/
    )
  })
})
