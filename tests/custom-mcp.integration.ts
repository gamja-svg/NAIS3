import { spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { request } from 'http'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  mcpInfoPath,
  recordMcpReport,
  startMcpServer,
  stopMcpServer
} from '../src/main/custom/mcp-server'
import { closeDb, getDb, initDb } from '../src/main/db'
import { createPreset, createScene, listScenes } from '../src/main/scenes/repo'
import sharp from '../src/main/sharp'

// [custom] 개인용 MCP: 다리(stdio) → 127.0.0.1 서버 → NAIS3 기능. 다리를 실제로 띄워 끝까지 돌려 본다
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {},
  shell: { trashItem: async () => undefined }
}))

const BRIDGE = resolve(__dirname, '../resources/nais3-mcp-bridge.cjs')
const generated: { file: string; presetId: number; sceneIds: number[] }[] = []
const requested: { file: string; copied?: unknown }[] = []

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-custom-mcp-'))
  initDb()
  generated.length = 0
  requested.length = 0
})
afterEach(() => {
  stopMcpServer()
  closeDb()
  rmSync(environment.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

async function start(): Promise<string> {
  startMcpServer({
    userData: environment.directory,
    execPath: process.execPath,
    bridgePath: BRIDGE,
    version: '1.0.33011',
    queueStatus: () => ({ items: [], running: false, delayMs: 0 }) as never,
    generate: (file, presetId, sceneIds) => generated.push({ file, presetId, sceneIds }),
    imported: () => undefined,
    requestDone: (event) => requested.push(event)
  })
  const info = mcpInfoPath(environment.directory)
  await vi.waitFor(() => expect(existsSync(info)).toBe(true))
  return info
}

/** 다리를 띄워 JSON-RPC 메시지를 보내고 id별 답을 모은다 */
async function bridge(
  info: string,
  messages: object[]
): Promise<Map<number, Record<string, unknown>>> {
  const child = spawn(process.execPath, [BRIDGE, info], { stdio: ['pipe', 'pipe', 'inherit'] })
  const answers = new Map<number, Record<string, unknown>>()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c: string) => {
    buffer += c
    let n
    while ((n = buffer.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buffer.slice(0, n)) as { id: number }
      buffer = buffer.slice(n + 1)
      answers.set(msg.id, msg)
    }
  })
  for (const m of messages) child.stdin.write(JSON.stringify(m) + '\n')
  const want = messages.filter((m) => 'id' in m).length
  await vi.waitFor(() => expect(answers.size).toBe(want), { timeout: 20_000 })
  child.stdin.end()
  return answers
}

const call = (id: number, name: string, args: object = {}): object => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args }
})
const result = (
  a: Record<string, unknown> | undefined
): { content: { type: string; text?: string; data?: string }[]; isError?: boolean } =>
  a?.result as never
const json = (a: Record<string, unknown> | undefined): Record<string, unknown> =>
  JSON.parse(result(a).content[0].text!) as Record<string, unknown>

describe('custom: personal MCP', () => {
  it(
    'answers initialize and lists tools through the stdio bridge',
    { timeout: 60_000 },
    async () => {
      const info = await start()
      const config = JSON.parse(readFileSync(info, 'utf8')) as Record<string, unknown>
      expect((config.claudeDesktopConfig as { nais3: { env: object } }).nais3.env).toEqual({
        ELECTRON_RUN_AS_NODE: '1'
      })
      const answers = await bridge(info, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't', version: '1' }
          }
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'nope' }
      ])
      expect((answers.get(1)?.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        'nais3'
      )
      const tools = (answers.get(2)?.result as { tools: { name: string }[] }).tools.map(
        (t) => t.name
      )
      expect(tools).toEqual(
        expect.arrayContaining([
          'nais_list_presets',
          'nais_list_scenes',
          'nais_get_scene',
          'nais_get_image',
          'nais_contact_sheet',
          'nais_import_scenes',
          'nais_generate',
          'nais_generation_status',
          'nais_queue_status',
          'nais_copy_scenes',
          'nais_push_back',
          'nais_request'
        ])
      )
      expect(answers.get(3)?.error).toBeTruthy()
    }
  )

  it(
    'reads presets, scenes and images, imports scenes and hands generation to the renderer',
    { timeout: 60_000 },
    async () => {
      const preset = createPreset('주루마블_시험_1')
      const a = createScene(preset, '101')
      createScene(preset, '102')
      const dir = join(environment.directory, 'pics')
      mkdirSync(dir, { recursive: true })
      const pic = join(dir, '101.webp')
      writeFileSync(
        pic,
        await sharp({ create: { width: 640, height: 960, channels: 3, background: '#c33' } })
          .webp()
          .toBuffer()
      )
      getDb()
        .prepare(
          `INSERT INTO images (file_path, payload_json, kind, seed, scene_id, favorite, created_at) VALUES (?, '{"parameters":{"director_reference_descriptions":[{}]}}', 'scene', 1, ?, 0, datetime('now'))`
        )
        .run(pic, a)
      const info = await start()
      const answers = await bridge(info, [
        call(1, 'nais_list_presets', { query: '주루마블' }),
        call(2, 'nais_list_scenes', { preset: '주루마블_시험_1', range: '101-101' }),
        call(3, 'nais_get_scene', { preset: '주루마블_시험_1', scene: '101' }),
        call(4, 'nais_get_image', { preset: '주루마블_시험_1', scene: '101', maxSide: 300 }),
        call(5, 'nais_get_scene', { preset: '없음', scene: '1' }),
        call(6, 'nais_import_scenes', {
          json: {
            preset: '주루마블_시험_1',
            scenes: [{ name: '103', prompt: 'x', negativePrompt: 'y', memo: '새씬' }]
          },
          generate: true
        }),
        call(7, 'nais_generate', { preset: '주루마블_시험_1', scenes: ['101', '102'] }),
        call(8, 'nais_generate', { preset: '주루마블_시험_1' }),
        call(9, 'nais_request', { body: { action: 'sortScenes', presets: ['주루마블_시험_1'] } }),
        call(10, 'nais_queue_status'),
        call(11, 'nais_contact_sheet', {
          preset: '주루마블_시험_1',
          range: '101-102',
          cols: 2,
          tile: 128
        })
      ])
      expect(json(answers.get(1))).toEqual([
        { name: '주루마블_시험_1', scenes: 2, pending: 1, autoPaint: 0, noImage: 1 }
      ])
      expect((json(answers.get(2)).scenes as unknown[]).length).toBe(1)
      const scene = json(answers.get(3))
      expect(scene.prompt).toBe('')
      expect(
        (scene.imageList as { file: string; cover?: boolean; referenceOn?: boolean }[])[0]
      ).toMatchObject({ file: '101.webp', cover: true, referenceOn: true })
      const image = result(answers.get(4)).content
      expect(image[1].type).toBe('image')
      const meta = await sharp(Buffer.from(image[1].data!, 'base64')).metadata()
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 200, 300])
      expect(result(answers.get(5)).isError).toBe(true)
      const imported = json(answers.get(6))
      expect(imported.added).toBe(1)
      expect(typeof imported.job).toBe('string')
      expect(listScenes(preset).map((s) => s.name)).toContain('103')
      const job7 = json(answers.get(7)).job as string
      expect(result(answers.get(8)).isError).toBe(true) // 범위 없이 전체는 안 뽑는다
      expect(json(answers.get(9)).ok).toBe(true)
      expect(json(answers.get(10)).pending).toBe(0)
      const sheet = result(answers.get(11)).content
      expect(sheet.map((c) => c.type)).toEqual(['text', 'image'])
      expect(JSON.parse(sheet[0].text!).missing).toEqual(['102'])
      expect(generated.map((g) => g.sceneIds.length)).toEqual([1, 2])
      expect(generated[1].file).toBe(`mcp:${job7}`)

      // 렌더러가 결과를 알리면 진행 상황으로 보인다
      recordMcpReport(`mcp:${job7}`, { done: true, generated: 2, failed: 0, scenes: [] })
      const status = await bridge(info, [call(1, 'nais_generation_status', { job: job7 })])
      expect(json(status.get(1))).toMatchObject({ done: true, generated: 2 })
    }
  )

  it(
    'copies scenes, pushes the cover back and keeps covers on generate',
    { timeout: 60_000 },
    async () => {
      const preset = createPreset('주루마블_한서진_N1_1')
      const a = createScene(preset, '195')
      const dir = join(environment.directory, 'pics')
      mkdirSync(dir, { recursive: true })
      const pic = join(dir, '195.png')
      writeFileSync(pic, 'raw')
      getDb()
        .prepare(
          `INSERT INTO images (file_path, payload_json, kind, seed, scene_id, favorite, created_at) VALUES (?, '{}', 'scene', 1, ?, 0, datetime('now'))`
        )
        .run(pic, a)
      const info = await start()
      const answers = await bridge(info, [
        call(1, 'nais_copy_scenes', {
          to: '주루마블_찐빠수정_1',
          items: [{ preset: '주루마블_한서진_N1_1', scenes: ['195'] }]
        }),
        call(2, 'nais_list_scenes', { preset: '주루마블_찐빠수정_1' }),
        call(3, 'nais_push_back', { preset: '주루마블_찐빠수정_1' }),
        call(4, 'nais_generate', {
          preset: '주루마블_한서진_N1_1',
          scenes: ['195'],
          keepCover: true
        })
      ])
      expect(json(answers.get(1)).copied).toMatchObject({
        created: true,
        scenes: [{ to: '한서진_N1_1_195', images: 1 }]
      })
      expect((json(answers.get(2)).scenes as { origin?: unknown }[])[0].origin).toEqual({
        preset: '주루마블_한서진_N1_1',
        scene: '195'
      })
      expect(json(answers.get(3)).pushedBack).toMatchObject({
        scenes: [{ scene: '한서진_N1_1_195', cover: true, updated: false }]
      })
      // 되돌리면서 정한 대표는 새 그림이 생기면 풀리는 고정 — keepCover가 계속 남는 고정으로 바꾼다
      expect(json(answers.get(4)).keptCovers).toBe(1)
      expect(requested.map((r) => r.file)).toEqual(['MCP', 'MCP'])
      expect(listScenes(preset)[0].imageCount).toBe(2)
    }
  )

  it(
    'rejects calls without the token and tells the bridge when NAIS3 is off',
    { timeout: 60_000 },
    async () => {
      const info = await start()
      const { port } = JSON.parse(readFileSync(info, 'utf8')) as { port: number }
      const status = await new Promise<number>((done) => {
        const req = request({ host: '127.0.0.1', port, path: '/call', method: 'POST' }, (res) =>
          done(res.statusCode ?? 0)
        )
        req.end('{"name":"nais_list_presets"}')
      })
      expect(status).toBe(401)
      stopMcpServer()
      const off = await bridge(info, [call(1, 'nais_list_presets')])
      expect(result(off.get(1)).isError).toBe(true)
      expect(result(off.get(1)).content[0].text).toMatch(/꺼져/)
    }
  )
})
