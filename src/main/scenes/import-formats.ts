import type {
  CharRefType,
  SceneCharacter,
  SceneCharacterReference,
  SceneImg2Img
} from '../../shared/types'

/** 씬 JSON 가져오기로 들어오는 씬 1개 (없는 필드는 저장할 때 기본값) */
export interface ImportedScene {
  name?: string
  /**
   * [custom] 없으면 씬 JSON에 prompt 칸이 없던 줄 — 같은 이름 씬의 내용(프롬프트·네거티브·크기)은
   * 그대로 두고 메모만 바꾼다. 같은 이름 씬이 없으면 새로 만들지 않고 건너뛴다.
   */
  prompt?: string
  negativePrompt?: string
  width?: number
  height?: number
  /** [custom] 씬 메모(별명) — 있으면 그 씬의 메모를 이 글로 (빈 글자면 지움) */
  memo?: string
  /** [custom] 씬별 투명 배경 — true면 켜고 false면 끈다 (칸이 없으면 그대로) */
  transparent?: boolean
  /** [custom] 네거 짝 자동 붙이기 — false면 이 씬은 붙이지 않고 true면 다시 붙인다 (칸이 없으면 그대로) */
  autoNegative?: boolean
  /** [custom] 정밀 레퍼런스 — false면 이 씬은 레퍼런스를 보내지 않고 true면 다시 보낸다 (칸이 없으면 그대로) */
  references?: boolean
  /** [custom] 씬별 i2i — 객체면 그 그림을 원본으로 i2i, null이면 끄고 t2i로 (칸이 없으면 그대로) */
  img2img?: SceneImg2Img | null
  /** [custom] 씬별 캐릭터 프롬프트 — 배열이면 그 인물들([]면 끄기), null이면 끄기 (칸이 없으면 그대로) */
  characters?: SceneCharacter[]
  /**
   * [custom] 보낸 칸만 바꾸기 — 같은 이름 씬이 있으면 빠진 칸(prompt·negativePrompt·width·height)은 지금 값 그대로.
   * 씬 JSON 맨 위 `"mode": "patch"`면 모든 줄이 이렇다.
   */
  patch?: boolean
  /** [custom] 지금 프롬프트 끝에 덧붙일 태그 (이미 있는 태그는 건너뜀). 있으면 patch로 친다 */
  promptAppend?: string
  /** [custom] 지금 네거티브 끝에 덧붙일 태그 (이미 있는 태그는 건너뜀). 있으면 patch로 친다 */
  negativeAppend?: string
  /** [custom] 다시 뽑아도 지금 대표 그림을 대표로 둔다 */
  keepCover?: boolean
}

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

export const I2I_DEFAULT_STRENGTH = 0.5
export const I2I_DEFAULT_NOISE = 0

/**
 * [custom] 씬 JSON의 `img2img` 칸 — `{ source, strength, noise }`. source는 그림 경로나 씬 번호(숫자도 됨).
 * null·false = 끄기. 칸이 없거나 source가 비었으면 undefined (그대로 둔다).
 * strength 0.01~0.99 (기본 0.5, 마스크가 있으면 1까지), noise 0~0.99 (기본 0) — 소수 둘째 자리까지.
 * mask = 인페인트 마스크 그림 경로 (흰색 = 다시 그릴 곳).
 */
export function parseImg2Img(v: unknown): SceneImg2Img | null | undefined {
  if (v === null || v === false) return null
  if (!isObj(v)) return undefined
  const raw = typeof v.source === 'number' ? String(v.source) : str(v.source)
  const source = raw?.normalize('NFC').trim()
  if (!source) return undefined
  const round = (n: number): number => Math.round(n * 100) / 100
  const strength = num(v.strength)
  const noise = num(v.noise)
  const mask = str(v.mask)?.normalize('NFC').trim()
  const top = mask ? 1 : 0.99
  return {
    source,
    strength:
      strength === undefined
        ? I2I_DEFAULT_STRENGTH
        : Math.min(top, Math.max(0.01, round(strength))),
    noise: noise === undefined ? I2I_DEFAULT_NOISE : Math.min(0.99, Math.max(0, round(noise))),
    ...(mask ? { mask } : {})
  }
}

/** NAI 캐릭터 프롬프트 한도 */
export const SCENE_CHARACTERS_MAX = 6
const position = (n: number): number => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000

/**
 * [custom] 씬 JSON의 `characters` 칸 — `[{ prompt, negativePrompt?, x?, y? }]` 최대 6명.
 * null·[] = 끄기([]). 칸이 없으면 undefined (그대로). prompt가 빈 인물은 뺀다.
 * x·y는 0~1(왼쪽 위가 0, 소수 셋째 자리까지). 둘 중 하나라도 없으면 위치 없음.
 */
const REF_TYPES: CharRefType[] = [
  'character',
  'character_mainoutfit',
  'character&style',
  'character&style_anyoutfit',
  'style',
  'costume'
]

/** [custom] 인물별 레퍼런스(시험) — `{ image, type?, strength?, fidelity?, bind? }`. image가 없으면 undefined */
export function parseCharacterReference(v: unknown): SceneCharacterReference | undefined {
  if (!isObj(v)) return undefined
  const image = str(v.image)?.normalize('NFC').trim()
  if (!image) return undefined
  const type = str(v.type)?.trim() as CharRefType | undefined
  const strength = num(v.strength)
  const fidelity = num(v.fidelity)
  const round = (n: number): number => Math.round(n * 100) / 100
  return {
    image,
    ...(type && REF_TYPES.includes(type) ? { type } : {}),
    ...(strength !== undefined ? { strength: round(Math.min(5, Math.max(0, strength))) } : {}),
    ...(fidelity !== undefined ? { fidelity: round(Math.min(1, Math.max(0, fidelity))) } : {}),
    ...(v.bind === false ? { bind: false } : {})
  }
}

export function parseCharacters(v: unknown): SceneCharacter[] | undefined {
  if (v === null) return []
  if (!Array.isArray(v)) return undefined
  return v
    .filter(isObj)
    .map((c) => {
      const prompt = str(c.prompt)?.trim() ?? ''
      const x = num(c.x)
      const y = num(c.y)
      const reference = parseCharacterReference(c.reference)
      return {
        prompt,
        negativePrompt: str(c.negativePrompt)?.trim() ?? '',
        ...(reference ? { reference } : {}),
        ...(x !== undefined && y !== undefined
          ? {
              x: position(x),
              y: position(y)
            }
          : {})
      }
    })
    .filter((c) => c.prompt)
    .slice(0, SCENE_CHARACTERS_MAX)
}

/**
 * 씬 JSON을 해석한다 — NAIS2 `importPreset`이 받던 형식을 모두 받는다.
 * - NAIS3/NAIS2 내보내기: `{ scenes: [{ name, prompt | scenePrompt, ... }] }`
 * - 구형 scene_preset_export.json: `[{ scene_name, scene_prompt }]`
 * - 상호작용 공유(NAI 에셋봇): `{ scenes: { key: { name, slots: [[{ prompt, enabled }]] } } }`
 *   — 슬롯마다 켜진 항목 하나씩 고른 조합이 각각 씬이 된다
 * - SDImageGenEasy: `{ presets: { SDImageGenEasy: [{ name, frontPrompt, backPrompt }] } }`
 * 형식을 알 수 없으면 null.
 */
export function parseSceneImport(raw: string): ImportedScene[] | null {
  let data: unknown
  try {
    // 메모장 등으로 저장하면 BOM이 붙는다
    data = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }

  if (Array.isArray(data)) {
    return data.filter(isObj).map((item) => ({
      name: str(item.scene_name),
      prompt: str(item.scene_prompt) ?? ''
    }))
  }
  if (!isObj(data)) return null

  if (Array.isArray(data.scenes)) {
    const patchAll = data.mode === 'patch' // [custom]
    const keepAll = data.keepCover === true // [custom]
    return data.scenes.filter(isObj).map((s) => ({
      name: str(s.name),
      // NAIS2 파일은 scenePrompt. [custom] 둘 다 없으면 메모만 바꾸는 줄 (내용은 그대로)
      prompt: str(s.prompt) ?? str(s.scenePrompt),
      negativePrompt: str(s.negativePrompt),
      width: num(s.width),
      height: num(s.height),
      ...(str(s.memo) !== undefined ? { memo: str(s.memo) } : {}), // [custom]
      ...(typeof s.transparent === 'boolean' ? { transparent: s.transparent } : {}), // [custom]
      ...(typeof s.autoNegative === 'boolean' ? { autoNegative: s.autoNegative } : {}), // [custom]
      ...(typeof s.references === 'boolean' ? { references: s.references } : {}), // [custom]
      ...(parseImg2Img(s.img2img) !== undefined ? { img2img: parseImg2Img(s.img2img) } : {}), // [custom]
      ...(parseCharacters(s.characters) !== undefined
        ? { characters: parseCharacters(s.characters) }
        : {}), // [custom]
      ...((s.patch ?? patchAll) === true ? { patch: true } : {}), // [custom]
      ...(str(s.promptAppend)?.trim() ? { promptAppend: str(s.promptAppend) } : {}), // [custom]
      ...(str(s.negativeAppend)?.trim() ? { negativeAppend: str(s.negativeAppend) } : {}), // [custom]
      ...((s.keepCover ?? keepAll) === true ? { keepCover: true } : {}) // [custom]
    }))
  }

  if (isObj(data.scenes)) {
    const scenes: ImportedScene[] = []
    for (const scene of Object.values(data.scenes)) {
      if (!isObj(scene) || !Array.isArray(scene.slots)) continue
      const prompts = slotCombinations(scene.slots)
      const name = str(scene.name) ?? 'Untitled'
      prompts.forEach((prompt, i) => {
        scenes.push({ name: prompts.length > 1 ? `${name}_${i + 1}` : name, prompt })
      })
    }
    return scenes
  }

  const easy = isObj(data.presets) ? data.presets.SDImageGenEasy : undefined
  if (Array.isArray(easy)) {
    return easy.filter(isObj).map((item) => ({
      name: str(item.name),
      prompt: [str(item.frontPrompt), str(item.backPrompt)].filter(Boolean).join(', ')
    }))
  }

  return null
}

/** 슬롯마다 켜진 항목 하나씩 골라 앞 슬롯부터 이어 붙인 모든 조합 (켜진 항목이 없는 슬롯은 건너뜀) */
function slotCombinations(slots: unknown[]): string[] {
  let results = ['']
  for (const slot of slots) {
    const items = Array.isArray(slot)
      ? slot.filter((item): item is Obj => isObj(item) && item.enabled !== false)
      : []
    if (items.length === 0) continue
    results = results.flatMap((prev) =>
      items.map((item) => {
        const prompt = str(item.prompt) ?? ''
        return prev ? `${prev}, ${prompt}` : prompt
      })
    )
  }
  return results
}
