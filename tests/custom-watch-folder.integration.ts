import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../src/main/db'
import {
  pickPresetByFileName,
  scanWatchFolder,
  setWatchFolderDir,
  setWatchFolderEnabled,
  stopWatchFolder
} from '../src/main/custom/watch-folder'
import { writeWatchGenerationReport } from '../src/main/custom/watch-result'
import {
  createPreset,
  createScene,
  exportScenesJson,
  getScene,
  listPresets,
  listScenes
} from '../src/main/scenes/repo'

// [custom] 감시 폴더(보관함 방식): 켠 뒤 생기거나 바뀐 파일만 불러오고, 파일은 건드리지 않는다
const environment = vi.hoisted(() => ({ directory: '', exportFile: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: environment.exportFile }) }
}))

let watchDir = ''
/** 감시를 켠 시각 — 테스트 파일은 이보다 뒤(또는 앞)로 시각을 직접 찍는다 */
const SINCE = Date.now() - 60_000
let clock = 0

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-custom-watch-'))
  environment.exportFile = join(environment.directory, 'export.json')
  watchDir = join(environment.directory, 'watch')
  mkdirSync(watchDir)
  clock = 0
  initDb()
  setWatchFolderDir(watchDir, SINCE)
  setWatchFolderEnabled(true, SINCE)
})
afterEach(() => {
  stopWatchFolder()
  closeDb()
  rmSync(environment.directory, { recursive: true, force: true })
})

/** 파일을 쓰고 수정 시각을 켠 시각 이후로 찍는다 (쓸 때마다 1초씩 뒤로) */
function drop(rel: string, body: unknown): void {
  const path = join(watchDir, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body))
  const at = new Date(SINCE + 10_000 + ++clock * 1000)
  utimesSync(path, at, at)
}
/** 다 써졌는지 보려고 첫 확인은 건너뛴다 — 두 번째 확인에서 처리된다 */
function settle(): ReturnType<typeof scanWatchFolder> {
  expect(scanWatchFolder()).toEqual([])
  return scanWatchFolder()
}
function tree(dir = watchDir, rel = ''): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tree(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`]
  )
}

describe('custom: pickPresetByFileName', () => {
  const presets = [
    { id: 1, name: 'D1' },
    { id: 2, name: 'D10' },
    { id: 3, name: 'N1' },
    { id: 4, name: '일상복' }
  ]
  it('matches a preset name bounded by non-word characters', () => {
    expect(pickPresetByFileName('0NURA_D1_v3.json', presets)).toEqual(presets[0])
    expect(pickPresetByFileName('0NURA_D10.json', presets)).toEqual(presets[1])
    expect(pickPresetByFileName('sub/d1.json', presets)).toEqual(presets[0])
    expect(pickPresetByFileName('0NURA 일상복 (2).json', presets)).toEqual(presets[3])
  })
  it('does not match inside a longer word', () => {
    expect(pickPresetByFileName('0NURA_D11.json', presets)).toBe('none')
    expect(pickPresetByFileName('XD1.json', presets)).toBe('none')
  })
  it('refuses to guess between presets', () => {
    expect(pickPresetByFileName('0NURA_D1_N1.json', presets)).toBe('ambiguous')
  })
  it('prefers the longest matching name', () => {
    const both = [
      { id: 1, name: 'D1' },
      { id: 2, name: '윤초아 D1' }
    ]
    expect(pickPresetByFileName('윤초아 D1.json', both)).toEqual(both[1])
  })
})

describe('custom: watch folder', () => {
  it('imports a new file in a subfolder into the preset named in the JSON, leaving the file in place', () => {
    const preset = createPreset('윤초아 D1')
    const kept = createScene(preset, '001')
    const body = {
      preset: '윤초아 D1',
      scenes: [
        { name: '001', prompt: 'new prompt' },
        { name: '002', prompt: 'added' }
      ]
    }
    drop('옆집 뒷계/json 모음/0NURA_D1_001-175_v21.json', body)
    const [event] = settle()
    expect(event).toEqual({
      file: '옆집 뒷계/json 모음/0NURA_D1_001-175_v21.json',
      ok: true,
      presetId: preset,
      presetName: '윤초아 D1',
      presetCreated: false,
      added: 1,
      updated: 1,
      unchanged: 0,
      sceneIds: [kept, listScenes(preset).find((s) => s.name === '002')!.id],
      memos: 0,
      skipped: 0
    })
    expect(getScene(kept)?.prompt).toBe('new prompt')
    expect(listScenes(preset).map((s) => s.name)).toEqual(['001', '002'])
    // 파일은 그 자리에 그대로, 옆에 결과 파일만 생긴다
    expect(tree()).toEqual([
      '옆집 뒷계/json 모음/0NURA_D1_001-175_v21.json',
      '옆집 뒷계/json 모음/0NURA_D1_001-175_v21.result.json'
    ])
    expect(JSON.parse(readFileSync(join(watchDir, event.file), 'utf-8'))).toEqual(body)
    expect(scanWatchFolder()).toEqual([])
    expect(scanWatchFolder()).toEqual([])
  })

  it('leaves a result file next to the scene JSON, and adds the generation report to it', () => {
    const preset = createPreset('결과 프리셋')
    createScene(preset, '001')
    drop('sub/v1.json', {
      preset: '결과 프리셋',
      scenes: [
        { name: '001', prompt: 'changed' },
        { name: '002', prompt: 'added' }
      ]
    })
    settle()
    const path = join(watchDir, 'sub/v1.result.json')
    const first = JSON.parse(readFileSync(path, 'utf-8'))
    expect(first).toMatchObject({
      file: 'sub/v1.json',
      ok: true,
      presetName: '결과 프리셋',
      added: 1,
      updated: 1,
      changedScenes: ['001', '002']
    })
    expect(first.sceneIds).toBeUndefined()
    expect(first.generation).toBeUndefined()

    writeWatchGenerationReport(watchDir, 'sub/v1.json', {
      done: true,
      generated: 1,
      failed: 1,
      scenes: [
        { scene: '001', state: 'generated', tries: 1, image: 'a.png' },
        { scene: '002', state: 'blocked', tries: 1, reason: 'guard' }
      ]
    })
    const second = JSON.parse(readFileSync(path, 'utf-8'))
    expect(second.changedScenes).toEqual(['001', '002'])
    expect(second.generation).toMatchObject({ done: true, generated: 1, failed: 1 })
    expect(second.generation.scenes[1]).toEqual({
      scene: '002',
      state: 'blocked',
      tries: 1,
      reason: 'guard'
    })
    // 결과 파일은 씬 JSON으로 다시 읽지 않고, 폴더 밖 이름에는 쓰지 않는다
    expect(scanWatchFolder()).toEqual([])
    writeWatchGenerationReport(watchDir, '../out.json', {
      done: true,
      generated: 0,
      failed: 0,
      scenes: []
    })
    expect(existsSync(join(watchDir, '../out.result.json'))).toBe(false)
  })

  it('imports piled-up files in the order they were written, so an old v9 never overwrites v10', () => {
    const preset = createPreset('순서')
    const scene = createScene(preset, '001')
    // v10을 나중에 썼다 — 이름순이면 v10이 v9보다 먼저라 v9가 덮어쓴다
    drop('set_v9.json', { preset: '순서', scenes: [{ name: '001', prompt: 'nine' }] })
    drop('set_v10.json', { preset: '순서', scenes: [{ name: '001', prompt: 'ten' }] })
    expect(settle().map((e) => e.file)).toEqual(['set_v9.json', 'set_v10.json'])
    expect(getScene(scene)?.prompt).toBe('ten')
  })

  it('breaks a tie in write time by number-aware name order', () => {
    const preset = createPreset('같은 시각')
    const scene = createScene(preset, '001')
    for (const [name, prompt] of [
      ['t_v10.json', 'ten'],
      ['t_v9.json', 'nine']
    ]) {
      const path = join(watchDir, name)
      writeFileSync(
        path,
        JSON.stringify({ preset: '같은 시각', scenes: [{ name: '001', prompt }] })
      )
      const at = new Date(SINCE + 30_000)
      utimesSync(path, at, at)
    }
    expect(settle().map((e) => e.file)).toEqual(['t_v9.json', 't_v10.json'])
    expect(getScene(scene)?.prompt).toBe('ten')
  })

  it('puts new scenes at their number instead of the end', () => {
    const preset = createPreset('번호 자리')
    for (const name of ['001', '003', '메모용', '005']) createScene(preset, name)
    drop('add.json', {
      preset: '번호 자리',
      scenes: [
        { name: '006', prompt: 'f' },
        { name: '002', prompt: 'b' },
        { name: '004', prompt: 'd' },
        { name: '새 씬', prompt: 'x' }
      ]
    })
    const [event] = settle()
    expect(event.added).toBe(4)
    // 있던 씬(001, 003, 메모용, 005)의 순서는 그대로, 새 씬만 번호 자리에
    expect(listScenes(preset).map((s) => s.name)).toEqual([
      '001',
      '002',
      '003',
      '004',
      '메모용',
      '005',
      '006',
      '새 씬'
    ])
  })

  it('leaves files that were there before watching was switched on', () => {
    const preset = createPreset('D1')
    const old = join(watchDir, 'old.json')
    writeFileSync(old, JSON.stringify({ preset: 'D1', scenes: [{ name: 'x', prompt: 'old' }] }))
    const before = new Date(SINCE - 3_600_000)
    utimesSync(old, before, before)
    // 만든 시각까지 과거인 파일만 '원래 있던 것'으로 본다 — 테스트에서는 기준 시각을 지금 이후로 당겨 확인
    setWatchFolderDir(watchDir, Date.now() + 60_000)
    expect(settle()).toEqual([])
    expect(listScenes(preset)).toHaveLength(0)
    expect(existsSync(old)).toBe(true)
  })

  it('imports again only when the file changes, and waits while it is still being written', () => {
    const preset = createPreset('D1')
    drop('a.json', { preset: 'D1', scenes: [{ name: '001', prompt: 'one' }] })
    expect(scanWatchFolder()).toEqual([])
    drop('a.json', { preset: 'D1', scenes: [{ name: '001', prompt: 'two' }] }) // 쓰는 중
    expect(settle()).toHaveLength(1)
    expect(listScenes(preset)[0].prompt).toBe('two')
    expect(settle()).toEqual([])
    drop('a.json', { preset: 'D1', scenes: [{ name: '001', prompt: 'three' }] })
    expect(settle()[0]).toMatchObject({ ok: true, added: 0, updated: 1, unchanged: 0 })
    // 내용이 같은 파일을 다시 저장하면 바뀐 씬이 없다 → 자동 생성 대상도 없다
    drop('a.json', { preset: 'D1', scenes: [{ name: '001', prompt: 'three' }] })
    expect(settle()[0]).toMatchObject({ ok: true, unchanged: 1, sceneIds: [] })
    expect(listScenes(preset)).toHaveLength(1)
  })

  it('remembers handled files across a restart', () => {
    createPreset('D1')
    drop('a.json', { preset: 'D1', scenes: [{ name: '001', prompt: 'p' }] })
    expect(settle()).toHaveLength(1)
    stopWatchFolder() // 프로그램 종료 흉내 — 메모리 기록이 사라진다
    expect(settle()).toEqual([])
    drop('b.json', { preset: 'D1', scenes: [{ name: '002', prompt: 'p' }] })
    stopWatchFolder() // 꺼져 있는 동안 들어온 파일은 다음에 켰을 때 불러온다
    expect(settle().map((e) => e.file)).toEqual(['b.json'])
  })

  it('creates the preset named in the JSON, but never from the file name alone', () => {
    const count = listPresets().length
    drop('0NURA_D5.json', { scenes: [{ name: '001', prompt: 'p' }] })
    expect(settle()[0]).toEqual({ file: '0NURA_D5.json', ok: false, reason: 'noPreset' })
    expect(listPresets()).toHaveLength(count)
    drop(
      '0NURA_D5.json',
      '\uFEFF' + JSON.stringify({ preset: ' 윤초아 D5 ', scenes: [{ name: '001', prompt: 'p' }] })
    )
    expect(settle()[0]).toMatchObject({ ok: true, presetName: '윤초아 D5', presetCreated: true })
    expect(listPresets().filter((p) => p.name === '윤초아 D5')).toHaveLength(1)
  })

  it('reports files it cannot use once, without touching scenes or files', () => {
    const preset = createPreset('D1')
    createPreset('N1')
    drop('D1_N1.json', { scenes: [{ name: '001', prompt: 'p' }] })
    drop('broken.json', '{ not json')
    drop('empty.json', { preset: 'D1', scenes: [] })
    drop('settings.json', { theme: 'dark' })
    // 쓴 순서대로 처리한다
    expect(settle().map((e) => [e.file, e.ok, e.reason])).toEqual([
      ['D1_N1.json', false, 'ambiguousPreset'],
      ['broken.json', false, 'unrecognized'],
      ['empty.json', false, 'empty'],
      ['settings.json', false, 'unrecognized']
    ])
    expect(listScenes(preset)).toHaveLength(0)
    // 씬 JSON인데 못 쓴 파일에만 이유를 적은 결과 파일이 생긴다
    expect(tree().sort()).toEqual([
      'D1_N1.json',
      'D1_N1.result.json',
      'broken.json',
      'empty.json',
      'empty.result.json',
      'settings.json'
    ])
    expect(JSON.parse(readFileSync(join(watchDir, 'empty.result.json'), 'utf-8'))).toMatchObject({
      ok: false,
      reason: 'empty'
    })
    expect(settle()).toEqual([])
  })

  it('ignores other file types and hidden folders, and does nothing while switched off', () => {
    const preset = createPreset('D1')
    const body = { preset: 'D1', scenes: [{ name: 'x', prompt: 'p' }] }
    drop('D1.txt', body)
    drop('.git/D1.json', body)
    drop('node_modules/pkg/package.json', body)
    expect(settle()).toEqual([])
    setWatchFolderEnabled(false)
    drop('D1.json', body)
    expect(settle()).toEqual([])
    expect(listScenes(preset)).toHaveLength(0)
  })

  it('[custom] skips folders and files whose name starts with an underscore', () => {
    const preset = createPreset('D1')
    const body = { preset: 'D1', scenes: [{ name: 'x', prompt: 'p' }] }
    drop('_draft/D1.json', body)
    drop('sub/_D1_old.json', body)
    expect(settle()).toEqual([])
    expect(listScenes(preset)).toHaveLength(0)
    drop('sub/D1.json', body)
    expect(settle()).toHaveLength(1)
  })

  it('[custom] changes scenes without the changed mark or regeneration when markChanged is false', () => {
    const preset = createPreset('D1')
    drop('D1.json', {
      preset: 'D1',
      scenes: [
        { name: '1', prompt: 'a' },
        { name: '2', prompt: 'b' }
      ]
    })
    settle()
    // 두 씬 다 그림이 있다 (미생성 아님)
    for (const s of listScenes(preset))
      getDb()
        .prepare(
          `INSERT INTO images (file_path, payload_json, kind, scene_id, favorite, created_at)
           VALUES (?, '{}', 'scene', ?, 0, datetime('now', '+1 minute'))`
        )
        .run(`/x/${s.name}.png`, s.id)
    expect(listScenes(preset).map((s) => s.pending)).toEqual([false, false])
    drop('D1_v2.json', {
      preset: 'D1',
      markChanged: false,
      scenes: [
        { name: '1', prompt: 'a2' },
        { name: '3', prompt: 'c' }
      ]
    })
    const [event] = settle()
    expect(event.updated).toBe(1)
    expect(event.unmarked).toBe(1)
    const three = listScenes(preset).find((s) => s.name === '3')!
    expect(event.sceneIds).toEqual([three.id]) // 새 씬만 뽑는다
    const after = listScenes(preset)
    expect(after.find((s) => s.name === '1')!.prompt).toBe('a2')
    expect(after.find((s) => s.name === '1')!.pending).toBe(false)
    expect(three.pending).toBe(true) // 새 씬은 미생성 그대로
  })

  it('does nothing when the folder is missing', () => {
    setWatchFolderDir(join(environment.directory, 'gone'), SINCE)
    expect(settle()).toEqual([])
  })

  it('writes the preset name into exported scene JSON', async () => {
    const preset = createPreset('윤초아 D1')
    createScene(preset, '001')
    await exportScenesJson(preset)
    const exported = JSON.parse(readFileSync(environment.exportFile, 'utf-8'))
    expect(exported.preset).toBe('윤초아 D1')
    expect(exported.scenes).toHaveLength(1)
  })
})
