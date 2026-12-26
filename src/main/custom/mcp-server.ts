import { execFileSync } from 'child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { createServer, type IncomingMessage, type Server } from 'http'
import { basename, join } from 'path'
import type {
  QueueStatus,
  Scene,
  WatchGenerationReport,
  WatchRequestEvent
} from '../../shared/types'
import { sceneNumberKey } from '../../shared/custom-scene-order'
import { getDb } from '../db'
import { isMemoryPath } from '../images/storage'
import { listPresets, listScenes, sceneCoverId } from '../scenes/repo'
import sharp from '../sharp'
import { markAutoCensored } from './censor'
import { pinCovers } from './keep-cover'
import { runWatchRequest } from './top-set'
import { importWatchFile } from './watch-folder'

/**
 * [custom] 개인용 NAIS3 MCP — Claude가 감시 폴더 파일 없이 NAIS3를 바로 읽고 부리게 한다.
 *
 * - NAIS3가 켜져 있는 동안 127.0.0.1에만 작은 HTTP 서버를 연다 (밖에서는 못 들어옴).
 * - 접속 정보(포트·토큰)와 도구 목록은 사용자 폴더의 `custom-mcp.json`에 쓴다.
 * - Claude 데스크톱 앱은 `resources/nais3-mcp-bridge.cjs`(NAIS3.exe를 Node로 돌림)를 MCP로 띄우고,
 *   다리가 이 파일을 읽어 요청을 넘긴다. NAIS3가 꺼져 있으면 다리가 "꺼져 있음"을 돌려준다.
 * - 생성은 렌더러의 감시 폴더 자동 생성 경로를 그대로 쓴다 (30장 한도·Anlas 검사 그대로).
 */

export interface McpDeps {
  userData: string
  /** 실행 파일·다리 스크립트 경로 (설정 예시용) */
  execPath: string
  bridgePath: string
  version: string
  queueStatus: () => QueueStatus
  /** 렌더러에 씬 생성을 맡긴다 (감시 폴더 자동 생성과 같은 길, 자동 생성 스위치는 안 봄) */
  generate: (file: string, presetId: number, sceneIds: number[]) => void
  /** 렌더러에 감시 폴더 불러오기처럼 알린다 (화면 새로 읽기) */
  imported: (event: ReturnType<typeof importWatchFile>) => void
  /** [custom] 요청을 처리했다 — 화면이 감시 폴더 요청처럼 새로 읽게 (모아보기는 알리지 않는다) */
  requestDone?: (event: WatchRequestEvent) => void
}

interface ToolResult {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  isError?: boolean
}

type Args = Record<string, unknown>

interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run: (args: Args) => Promise<ToolResult> | ToolResult
}

const text = (value: unknown): ToolResult => ({
  content: [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }
  ]
})
const omit = (o: Args, keys: string[]): Args =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))
const fail = (message: string): ToolResult => ({ ...text(message), isError: true })

const norm = (s: string): string => s.normalize('NFC').trim().toLowerCase()
const exact = (s: string): string => s.normalize('NFC').trim()

const str = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''

function findPreset(name: unknown): { id: number; name: string } | string {
  const want = str(name).trim()
  if (!want) return 'preset이 비었습니다'
  const presets = listPresets()
  const hit =
    presets.filter((p) => p.name.trim() === want).length === 1
      ? presets.find((p) => p.name.trim() === want)
      : presets.filter((p) => norm(p.name) === norm(want)).length === 1
        ? presets.find((p) => norm(p.name) === norm(want))
        : undefined
  if (hit) return { id: hit.id, name: hit.name }
  const same = presets.filter((p) => norm(p.name) === norm(want)).length
  return same > 1
    ? `같은 이름 프리셋이 ${same}개 있습니다: ${want}`
    : `프리셋을 찾을 수 없습니다: ${want}`
}

/** "101-250" → [101, 250] */
function parseRange(raw: unknown): [number, number] | null {
  if (typeof raw !== 'string') return null
  const m = /^\s*(\d*)\s*[-~]\s*(\d*)\s*$/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
  if (!m) return null
  const lo = m[1] ? Number(m[1]) : 0
  const hi = m[2] === undefined ? lo : m[2] ? Number(m[2]) : Infinity
  return lo <= hi ? [lo, hi] : [hi, lo]
}

function pickScenes(all: Scene[], args: Args): Scene[] {
  if (Array.isArray(args.scenes) && args.scenes.length > 0) {
    const names = args.scenes.map((n) => exact(str(n)))
    return all.filter((s) => names.includes(exact(s.name)))
  }
  const range = parseRange(args.range)
  if (range)
    return all.filter((s) => {
      const key = sceneNumberKey(s.name)
      return !!key && key[0] >= range[0] && key[0] <= range[1]
    })
  return all
}

interface ImageRow {
  id: number
  file_path: string
  favorite: number
  created_at: string
  payload_json: string | null
}

/** 씬 그림 — 대표 맨 앞, 나머지는 최근 순 */
function sceneImages(sceneId: number): ImageRow[] {
  const rows = getDb()
    .prepare(
      'SELECT id, file_path, favorite, created_at, payload_json FROM images WHERE scene_id = ? ORDER BY id DESC'
    )
    .all(sceneId) as ImageRow[]
  const cover = sceneCoverId(sceneId)
  const at = rows.findIndex((r) => r.id === cover)
  if (at > 0) rows.unshift(...rows.splice(at, 1))
  return rows
}

const fileName = (p: string): string => basename(p.replace(/\\/g, '/'))

function referenceOn(payload: string | null): boolean | null {
  if (!payload) return null
  try {
    const refs = (JSON.parse(payload) as { parameters?: Record<string, unknown> }).parameters
      ?.director_reference_descriptions
    return Array.isArray(refs) ? refs.length > 0 : refs != null
  } catch {
    return null
  }
}

/** 그림 파일을 긴 변 maxSide 이하 jpg로 (파일을 읽어 넘긴다 — 경로로 열면 Windows에서 잠긴다) */
async function jpegOf(path: string, maxSide: number): Promise<string> {
  const buf = await sharp(readFileSync(path))
    .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 82 })
    .toBuffer()
  return buf.toString('base64')
}

/** 요청 파일 한 장을 임시 폴더에 쓰고 감시 폴더 요청과 똑같이 돌린다 */
async function runRequest(
  tmp: string,
  body: Args,
  done?: (event: WatchRequestEvent) => void
): Promise<Record<string, unknown>> {
  mkdirSync(tmp, { recursive: true })
  const name = `${randomUUID()}.request.json`
  writeFileSync(join(tmp, name), JSON.stringify(body))
  try {
    const event = await runWatchRequest(tmp, name)
    if (done && body.action !== 'contactSheet') done({ ...event, file: 'MCP' })
    const result = join(tmp, name.replace('.request.json', '.result.json'))
    return existsSync(result)
      ? (JSON.parse(readFileSync(result, 'utf8')) as Record<string, unknown>)
      : {}
  } finally {
    rmSync(join(tmp, name), { force: true })
    rmSync(join(tmp, name.replace('.request.json', '.result.json')), { force: true })
  }
}

/** MCP로 맡긴 생성의 결과 (렌더러가 감시 폴더 결과처럼 알려 준다) */
const reports = new Map<string, WatchGenerationReport & { updatedAt: string }>()
export const MCP_JOB_PREFIX = 'mcp:'

/** 렌더러가 보낸 생성 결과를 받아 둔다 — `mcp:`로 시작하는 파일 이름만 */
export function recordMcpReport(file: string, report: WatchGenerationReport): boolean {
  if (!file.startsWith(MCP_JOB_PREFIX)) return false
  reports.set(file.slice(MCP_JOB_PREFIX.length), { ...report, updatedAt: new Date().toISOString() })
  // 오래된 것은 버린다
  if (reports.size > 50) reports.delete(reports.keys().next().value as string)
  return true
}

const sceneBrief = (s: Scene): Record<string, unknown> => ({
  name: s.name,
  ...(s.memo ? { memo: s.memo } : {}),
  size: `${s.width}x${s.height}`,
  images: s.imageCount,
  ...(s.pending ? { pending: true } : {}),
  ...(s.autoCensor ? { autoPaint: true } : {}),
  ...(s.transparent ? { transparent: true } : {}),
  ...(s.referencesOff ? { referencesOff: true } : {}),
  ...(s.img2img ? { i2i: s.img2img.mask ? 'inpaint' : 'i2i' } : {}),
  ...(s.characters?.length ? { characters: s.characters.length } : {}),
  ...(s.origin ? { origin: s.origin } : {})
})

export function mcpTools(deps: McpDeps): ToolDef[] {
  const tmp = join(deps.userData, 'custom-mcp', 'tmp')
  const presetArg = { type: 'string', description: 'NAIS3 프리셋 이름 (정확히)' }
  const scenesArg = { type: 'array', items: { type: 'string' }, description: '씬 이름(번호) 목록' }
  const rangeArg = {
    type: 'string',
    description: '씬 번호 범위, 예: "101-250" (씬 이름 앞 번호 기준)'
  }

  const startGeneration = (presetId: number, sceneIds: number[]): string => {
    const job = randomUUID().slice(0, 8)
    reports.set(job, {
      done: false,
      generated: 0,
      failed: 0,
      scenes: [],
      updatedAt: new Date().toISOString()
    })
    deps.generate(`${MCP_JOB_PREFIX}${job}`, presetId, sceneIds)
    return job
  }

  return [
    {
      name: 'nais_list_presets',
      description:
        'NAIS3 프리셋 목록과 프리셋마다 씬 수·미생성·확인 전 자동칠 수. query로 이름 일부를 걸러 낸다.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: '이름에 들어간 글자 (없으면 전체)' } }
      },
      run: (args) => {
        const q = norm(str(args.query))
        const out = listPresets()
          .filter((p) => !q || norm(p.name).includes(q))
          .map((p) => {
            const scenes = markAutoCensored(listScenes(p.id))
            return {
              name: p.name,
              scenes: scenes.length,
              pending: scenes.filter((s) => s.pending).length,
              autoPaint: scenes.filter((s) => s.autoCensor).length,
              noImage: scenes.filter((s) => s.imageCount === 0).length
            }
          })
        return text(out)
      }
    },
    {
      name: 'nais_list_scenes',
      description:
        '프리셋의 씬 목록(이름·메모·크기·그림 수·미생성·자동칠·투명·레퍼런스 끔·i2i·인물 수). scenes나 range로 고르고, pendingOnly면 미생성만.',
      inputSchema: {
        type: 'object',
        properties: {
          preset: presetArg,
          scenes: scenesArg,
          range: rangeArg,
          pendingOnly: { type: 'boolean' },
          autoPaintOnly: { type: 'boolean' }
        },
        required: ['preset']
      },
      run: (args) => {
        const preset = findPreset(args.preset)
        if (typeof preset === 'string') return fail(preset)
        let scenes = pickScenes(markAutoCensored(listScenes(preset.id)), args)
        if (args.pendingOnly === true) scenes = scenes.filter((s) => s.pending)
        if (args.autoPaintOnly === true) scenes = scenes.filter((s) => s.autoCensor)
        return text({ preset: preset.name, count: scenes.length, scenes: scenes.map(sceneBrief) })
      }
    },
    {
      name: 'nais_get_scene',
      description:
        '씬 하나의 전부 — prompt·negativePrompt·메모·크기·i2i·인물 칸·그림 목록(대표가 맨 앞, 최대 limit장).',
      inputSchema: {
        type: 'object',
        properties: {
          preset: presetArg,
          scene: { type: 'string', description: '씬 이름(번호)' },
          limit: { type: 'number', description: '그림 목록 최대 수 (기본 20)' }
        },
        required: ['preset', 'scene']
      },
      run: (args) => {
        const preset = findPreset(args.preset)
        if (typeof preset === 'string') return fail(preset)
        const want = exact(str(args.scene))
        const found = markAutoCensored(listScenes(preset.id)).filter((s) => exact(s.name) === want)
        if (found.length === 0) return fail(`씬을 찾을 수 없습니다: ${want}`)
        if (found.length > 1) return fail(`같은 이름 씬이 ${found.length}개 있습니다: ${want}`)
        const s = found[0]
        const limit = Math.max(1, Math.min(200, Number(args.limit) || 20))
        const images = sceneImages(s.id)
        return text({
          preset: preset.name,
          ...sceneBrief(s),
          prompt: s.prompt,
          negativePrompt: s.negativePrompt,
          ...(s.img2img ? { img2img: s.img2img } : {}),
          ...(s.characters?.length ? { characters: s.characters } : {}),
          imageList: images.slice(0, limit).map((i, n) => ({
            file: fileName(i.file_path),
            ...(n === 0 ? { cover: true } : {}),
            ...(i.favorite ? { favorite: true } : {}),
            created: i.created_at,
            ...(referenceOn(i.payload_json) ? { referenceOn: true } : {})
          })),
          ...(images.length > limit ? { moreImages: images.length - limit } : {})
        })
      }
    },
    {
      name: 'nais_get_image',
      description:
        '씬 그림 한 장을 이미지로 돌려준다 (긴 변 maxSide 이하 jpg). file을 안 주면 pick: top(대표, 기본) / latest(가장 최근).',
      inputSchema: {
        type: 'object',
        properties: {
          preset: presetArg,
          scene: { type: 'string' },
          file: { type: 'string', description: '그림 파일 이름 (확장자 없어도 됨)' },
          pick: { type: 'string', enum: ['top', 'latest'] },
          maxSide: { type: 'number', description: '기본 768, 최대 1600' }
        },
        required: ['preset', 'scene']
      },
      run: async (args) => {
        const preset = findPreset(args.preset)
        if (typeof preset === 'string') return fail(preset)
        const want = exact(str(args.scene))
        const scene = listScenes(preset.id).find((s) => exact(s.name) === want)
        if (!scene) return fail(`씬을 찾을 수 없습니다: ${want}`)
        const images = sceneImages(scene.id).filter(
          (i) => !isMemoryPath(i.file_path) && existsSync(i.file_path)
        )
        if (images.length === 0) return fail(`그림이 없습니다: ${want}`)
        const file = str(args.file).normalize('NFC').trim().toLowerCase()
        const chosen = file
          ? images.find((i) => {
              const n = fileName(i.file_path).normalize('NFC').toLowerCase()
              return n === file || n.replace(/\.[^.]+$/, '') === file
            })
          : args.pick === 'latest'
            ? [...images].sort((a, b) => b.id - a.id)[0]
            : images[0]
        if (!chosen) return fail(`씬 ${want}에 그림 ${str(args.file)}이 없습니다`)
        const maxSide = Math.max(128, Math.min(1600, Number(args.maxSide) || 768))
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                scene: scene.name,
                file: fileName(chosen.file_path),
                ...(referenceOn(chosen.payload_json) ? { referenceOn: true } : {})
              })
            },
            { type: 'image', data: await jpegOf(chosen.file_path, maxSide), mimeType: 'image/jpeg' }
          ]
        }
      }
    },
    {
      name: 'nais_contact_sheet',
      description:
        '모아보기 — 씬마다 그림 한 장씩 모은 jpg를 이미지로 바로 돌려준다 (감시 폴더 contactSheet와 같은 칸, to 없음).',
      inputSchema: {
        type: 'object',
        properties: {
          preset: presetArg,
          scenes: scenesArg,
          range: rangeArg,
          pick: { type: 'string', enum: ['latest', 'top'] },
          since: {
            type: 'string',
            description: '이 시각 뒤 그림만, 예: 2026-12-25T09:00:00+09:00'
          },
          perSheet: { type: 'number' },
          cols: { type: 'number' },
          tile: { type: 'number' }
        },
        required: ['preset']
      },
      run: async (args) => {
        const dir = join(tmp, `sheet-${randomUUID()}`)
        try {
          const result = await runRequest(tmp, {
            ...args,
            action: 'contactSheet',
            to: join(dir, 'sheet.jpg')
          })
          const sheets = Array.isArray(result.sheets) ? (result.sheets as string[]) : []
          const rest = omit(result, ['sheets', 'contactSheet', 'finishedAt', 'file'])
          const content: ToolResult['content'] = [{ type: 'text', text: JSON.stringify(rest) }]
          for (const path of sheets)
            if (existsSync(path))
              content.push({
                type: 'image',
                data: readFileSync(path).toString('base64'),
                mimeType: 'image/jpeg'
              })
          return { content, ...(result.ok === false ? { isError: true } : {}) }
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    },
    {
      name: 'nais_import_scenes',
      description:
        '씬 JSON을 감시 폴더에 넣은 것처럼 불러온다(같은 칸: preset·markChanged·scenes[...]). generate가 true면 바뀐 씬을 바로 뽑고 job을 돌려준다 (자동 생성 스위치와 상관없음, 30장 한도).',
      inputSchema: {
        type: 'object',
        properties: {
          json: {
            type: 'object',
            description: '씬 JSON 전체 ({ "preset": ..., "scenes": [...] })'
          },
          generate: { type: 'boolean', description: '바뀐 씬을 바로 뽑기 (기본 false)' },
          keepCover: {
            type: 'boolean',
            description: '다시 뽑아도 지금 대표 그림을 대표로 둔다 (json 맨 위 keepCover와 같다)'
          }
        },
        required: ['json']
      },
      run: (args) => {
        if (!args.json || typeof args.json !== 'object') return fail('json이 비었습니다')
        mkdirSync(tmp, { recursive: true })
        const name = `${randomUUID()}.json`
        const json =
          args.keepCover === true ? { ...(args.json as Args), keepCover: true } : args.json
        writeFileSync(join(tmp, name), JSON.stringify(json))
        try {
          const event = importWatchFile(tmp, name)
          deps.imported(event)
          const rest = omit(event as unknown as Args, ['file'])
          if (
            args.generate === true &&
            event.ok &&
            event.presetId != null &&
            event.sceneIds?.length
          ) {
            const job = startGeneration(event.presetId, event.sceneIds)
            return text({ ...rest, job })
          }
          return { ...text(rest), ...(event.ok ? {} : { isError: true }) }
        } finally {
          rmSync(join(tmp, name), { force: true })
        }
      }
    },
    {
      name: 'nais_generate',
      description:
        '이미 있는 씬을 지금 프롬프트 그대로 한 장씩 뽑는다 (자동 생성과 같은 길, 30장 한도·Anlas 검사). job을 돌려주니 nais_generation_status로 확인.',
      inputSchema: {
        type: 'object',
        properties: {
          preset: presetArg,
          scenes: scenesArg,
          range: rangeArg,
          keepCover: {
            type: 'boolean',
            description: '새 그림은 목록 뒤에 붙이고 지금 대표 그림을 대표로 둔다 (검열해 둔 씬)'
          }
        },
        required: ['preset']
      },
      run: (args) => {
        const preset = findPreset(args.preset)
        if (typeof preset === 'string') return fail(preset)
        if (!(Array.isArray(args.scenes) && args.scenes.length > 0) && !parseRange(args.range))
          return fail('scenes나 range가 필요합니다 (프리셋 전체는 안 뽑습니다)')
        const scenes = pickScenes(listScenes(preset.id), args)
        if (scenes.length === 0) return fail('뽑을 씬이 없습니다')
        if (scenes.length > 30) return fail(`한 번에 30씬까지입니다 (${scenes.length}씬)`)
        const kept = args.keepCover === true ? pinCovers(scenes.map((s) => s.id)).length : 0
        const job = startGeneration(
          preset.id,
          scenes.map((s) => s.id)
        )
        return text({
          preset: preset.name,
          scenes: scenes.map((s) => s.name),
          job,
          ...(args.keepCover === true ? { keptCovers: kept } : {})
        })
      }
    },
    {
      name: 'nais_generation_status',
      description:
        'nais_generate·nais_import_scenes(generate)로 맡긴 생성의 진행 — done, 씬별 state(generated/failed/blocked/cancelled), image, reason.',
      inputSchema: {
        type: 'object',
        properties: { job: { type: 'string' } },
        required: ['job']
      },
      run: (args) => {
        const report = reports.get(str(args.job))
        return report
          ? text(report)
          : fail(`job을 찾을 수 없습니다 (NAIS3를 다시 켰다면 사라짐): ${str(args.job)}`)
      }
    },
    {
      name: 'nais_queue_status',
      description: 'NAIS3 생성 대기열 — 대기·생성 중·끝남·실패 수와 지금 뽑는 씬.',
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        const status = deps.queueStatus()
        const count = (state: string): number =>
          status.items.filter((i) => i.state === state).length
        return text({
          running: status.running,
          pending: count('pending'),
          generating: count('generating'),
          done: count('done'),
          failed: count('failed'),
          active: status.items
            .filter((i) => i.state === 'generating' || i.state === 'pending')
            .slice(0, 30)
            .map((i) => ({ state: i.state, sceneId: i.request.sceneId ?? null })),
          errors: status.items
            .filter((i) => i.state === 'failed' && i.error)
            .slice(-5)
            .map((i) => i.error)
        })
      }
    },
    {
      name: 'nais_copy_scenes',
      description:
        '씬을 그림째 다른 프리셋에 복사한다 (원본은 그대로, to 프리셋이 없으면 만듦). 프롬프트·인물·i2i·메모·그림 파일·검열 칠까지 옮기고 복사본에 원래 자리(origin)를 남긴다. 이름은 name 꼴 (기본 {presetShort}_{scene}, 예 한서진_N1_1_195). 같은 이름이 이미 있으면 건너뛴다.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '복사해 넣을 프리셋 이름' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { preset: presetArg, scenes: scenesArg },
              required: ['preset', 'scenes']
            }
          },
          images: { type: 'string', enum: ['all', 'cover', 'latest'], description: '기본 all' },
          name: {
            type: 'string',
            description:
              '복사본 이름 꼴 — {preset}·{presetShort}·{scene} (기본 {presetShort}_{scene})'
          }
        },
        required: ['to', 'items']
      },
      run: async (args) => {
        const result = await runRequest(tmp, { ...args, action: 'copyScenes' }, deps.requestDone)
        const rest = omit(result, ['file'])
        return { ...text(rest), ...(result.ok === false ? { isError: true } : {}) }
      }
    },
    {
      name: 'nais_push_back',
      description:
        '복사본 씬의 대표 그림(검열 칠 포함)을 원래 씬 그림 목록에 넣는다. setCover(기본 true)면 원래 씬 대표로. 원래 씬의 다른 그림은 안 지움. 같은 그림을 다시 보내면 그 파일을 고쳐 쓴다. scenes를 안 주면 원래 자리가 있는 씬 전부.',
      inputSchema: {
        type: 'object',
        properties: {
          preset: { type: 'string', description: '복사본 프리셋 이름' },
          scenes: scenesArg,
          setCover: { type: 'boolean' }
        },
        required: ['preset']
      },
      run: async (args) => {
        const result = await runRequest(
          tmp,
          { ...args, action: 'pushBackToOrigin' },
          deps.requestDone
        )
        const rest = omit(result, ['file'])
        return { ...text(rest), ...(result.ok === false ? { isError: true } : {}) }
      }
    },
    {
      name: 'nais_request',
      description:
        '감시 폴더 요청 파일과 같은 일을 바로 한다. body = 요청 JSON 그대로 (action: autoGenerate · exportTopSet(byOrigin) · contactSheet · clearChanged · setCover · keepCover · copyScenes · pushBackToOrigin · deleteScenes · renameScenes · sortScenes · fragments · autoCensor · censorModel). 결과 파일 내용을 돌려준다. autoCensor·censorModel·deleteScenes는 관리자가 시켰을 때만.',
      inputSchema: {
        type: 'object',
        properties: { body: { type: 'object', description: '요청 JSON ({ "action": ..., ... })' } },
        required: ['body']
      },
      run: async (args) => {
        if (!args.body || typeof args.body !== 'object') return fail('body가 비었습니다')
        const result = await runRequest(tmp, args.body as Args, deps.requestDone)
        const rest = omit(result, ['file'])
        return { ...text(rest), ...(result.ok === false ? { isError: true } : {}) }
      }
    }
  ]
}

/**
 * [custom] Claude 앱이 띄운 MCP 다리 프로세스를 끈다 (Windows).
 * 다리는 설치 폴더의 NAIS3.exe를 Node로 돌리므로, 켜져 있으면 업데이트 설치기가 실행 파일을 덮어쓰지 못한다.
 * 끈 다리는 Claude 앱을 다시 켜면 새 판으로 다시 뜬다. 실패해도 조용히 넘어간다.
 */
export function stopMcpBridges(): void {
  if (process.platform !== 'win32') return
  const script =
    'Get-CimInstance Win32_Process | ' +
    "Where-Object { $_.Name -eq 'NAIS3.exe' -and $_.ProcessId -ne " +
    String(process.pid) +
    " -and $_.CommandLine -like '*nais3-mcp-bridge*' } | " +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 10_000,
      windowsHide: true,
      stdio: 'ignore'
    })
  } catch {
    // 못 꺼도 업데이트는 그대로 시도한다
  }
}

/** 접속 정보 파일 — 다리가 읽는다 */
export function mcpInfoPath(userData: string): string {
  return join(userData, 'custom-mcp.json')
}

const tokenOk = (req: IncomingMessage, token: string): boolean => {
  const got = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''))
  const want = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

let server: Server | null = null

/** MCP 서버를 연다 — 이미 열려 있으면 그대로 */
export function startMcpServer(deps: McpDeps): void {
  if (server) return
  const tools = mcpTools(deps)
  const token = randomBytes(24).toString('hex')
  // 지난번 임시 파일 정리
  rmSync(join(deps.userData, 'custom-mcp', 'tmp'), { recursive: true, force: true })
  server = createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || req.url !== '/call') return send(404, { error: 'not found' })
    // 브라우저에서 오는 요청은 받지 않는다 (같은 PC의 웹페이지가 찌르는 것 막기)
    if (req.headers.origin) return send(403, { error: 'forbidden' })
    if (!tokenOk(req, token)) return send(401, { error: 'unauthorized' })
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > 32 * 1024 * 1024) req.destroy()
      else chunks.push(c)
    })
    req.on('end', () => {
      let body: { name?: string; arguments?: Args }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body
      } catch {
        return send(400, { error: 'bad json' })
      }
      const tool = tools.find((t) => t.name === body.name)
      if (!tool) return send(200, fail(`없는 도구입니다: ${String(body.name)}`))
      Promise.resolve()
        .then(() => tool.run(body.arguments ?? {}))
        .then((result) => send(200, result))
        .catch((e: unknown) => send(200, fail(e instanceof Error ? e.message : String(e))))
    })
  })
  server.on('error', (e) => console.error('[custom] mcp server failed', e))
  server.listen(0, '127.0.0.1', () => {
    const address = server?.address()
    if (!address || typeof address === 'string') return
    mkdirSync(deps.userData, { recursive: true })
    writeFileSync(
      mcpInfoPath(deps.userData),
      JSON.stringify(
        {
          port: address.port,
          token,
          version: deps.version,
          pid: process.pid,
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema
          })),
          // Claude 데스크톱 앱 설정(claude_desktop_config.json)의 mcpServers에 넣을 값
          claudeDesktopConfig: {
            nais3: {
              command: deps.execPath,
              args: [deps.bridgePath, mcpInfoPath(deps.userData)],
              env: { ELECTRON_RUN_AS_NODE: '1' }
            }
          }
        },
        null,
        2
      )
    )
  })
}

export function stopMcpServer(): void {
  server?.close()
  server = null
}

/** 시험용 — 임시 폴더 안을 비운다 */
export function clearMcpTemp(userData: string): void {
  const dir = join(userData, 'custom-mcp', 'tmp')
  if (existsSync(dir))
    for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true })
}
