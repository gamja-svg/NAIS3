import { describe, expect, it } from 'vitest'
import {
  AUTO_CHANNELS,
  AUTO_CLASSES,
  decodeAuto,
  decodeDetections,
  detectionMask,
  dilate,
  hasTag,
  letterboxInput,
  letterboxOf,
  mostlyWhite,
  parseTags,
  positivePrompt,
  pyRound,
  unionAlpha,
  type Detection,
  type MaskRegion
} from '../src/main/custom/censor-auto-core'
import { AUTO_PAD_MAX, AUTO_PAD_MIN, stepPad } from '../src/shared/custom-censor-auto'

// [custom] 딸깍 검열: 모델 입력 만들기와 출력 풀기 (ultralytics와 같은 순서), 걸러내기, 태그

describe('custom: auto censor letterbox', () => {
  it('rounds half to even like Python', () => {
    expect([0.5, 1.5, 2.5, 2.4, 2.6, 3.5].map(pyRound)).toEqual([0, 2, 2, 2, 3, 4])
  })

  it('scales the long side to 1280 and centres the short side', () => {
    expect(letterboxOf(1024, 1024)).toEqual({ r: 1.25, nw: 1280, nh: 1280, left: 0, top: 0 })
    const tall = letterboxOf(832, 1216)
    expect(tall).toMatchObject({ nw: 876, nh: 1280, left: 202, top: 0 })
    expect(letterboxOf(1216, 832)).toMatchObject({ nw: 1280, nh: 876, left: 0, top: 202 })
  })

  it('copies pixels unchanged at the same size and fills the margin with 114', () => {
    // 2×1 그림을 4×4 칸에 — 키우지 않고 가운데에 놓는 꼴
    const rgb = Uint8Array.from([10, 20, 30, 200, 210, 220])
    const input = letterboxInput(rgb, 2, 1, { r: 1, nw: 2, nh: 1, left: 1, top: 1 }, 4)
    const at = (c: number, x: number, y: number): number =>
      Math.round(input[c * 16 + y * 4 + x] * 255)
    expect([at(0, 1, 1), at(1, 1, 1), at(2, 1, 1)]).toEqual([10, 20, 30])
    expect([at(0, 2, 1), at(1, 2, 1), at(2, 2, 1)]).toEqual([200, 210, 220])
    expect([at(0, 0, 0), at(1, 3, 3), at(2, 0, 2)]).toEqual([114, 114, 114])
  })

  it('upscales with centred bilinear samples like cv2', () => {
    // 2픽셀 → 4픽셀: 샘플 자리 -0.25(→0), 0.25, 0.75, 1.25(→끝)
    const rgb = Uint8Array.from([0, 0, 0, 100, 100, 100])
    const input = letterboxInput(rgb, 2, 1, { r: 2, nw: 4, nh: 2, left: 0, top: 0 }, 4)
    const row = [0, 1, 2, 3].map((x) => Math.round(input[x] * 255))
    expect(row).toEqual([0, 25, 75, 100])
  })
})

/** 앵커 n개짜리 가짜 출력 — 앵커마다 (cx, cy, w, h, 클래스, 점수, 계수) */
function fakeOutput(
  anchors: { cx: number; cy: number; w: number; h: number; cls: number; score: number }[]
): Float32Array {
  const n = anchors.length
  const out = new Float32Array(AUTO_CHANNELS * n)
  anchors.forEach((a, i) => {
    out[i] = a.cx
    out[n + i] = a.cy
    out[2 * n + i] = a.w
    out[3 * n + i] = a.h
    out[(4 + a.cls) * n + i] = a.score
    out[(4 + AUTO_CLASSES.length) * n + i] = 1 // 첫 번째 계수만 1
  })
  return out
}

describe('custom: auto censor decode', () => {
  const box = letterboxOf(1024, 1024) // r = 1.25, 여백 없음

  it('keeps boxes over the threshold, suppresses overlaps of the same class only, and maps to picture pixels', () => {
    const out = fakeOutput([
      { cx: 500, cy: 500, w: 100, h: 100, cls: 1, score: 0.9 },
      { cx: 505, cy: 505, w: 100, h: 100, cls: 1, score: 0.5 }, // 같은 클래스·많이 겹침 → 빠짐
      { cx: 505, cy: 505, w: 100, h: 100, cls: 2, score: 0.4 }, // 다른 클래스 → 남음
      { cx: 100, cy: 100, w: 50, h: 50, cls: 3, score: 0.1 }, // 기준 아래 → 빠짐
      { cx: 1270, cy: 10, w: 40, h: 40, cls: 6, score: 0.3 } // 그림 밖으로 나간 상자 → 잘림
    ])
    const dets = decodeDetections(out, 5, box, 1024, 1024)
    expect(dets.map((d) => [d.cls, d.conf])).toEqual([
      [1, expect.closeTo(0.9, 5)],
      [2, expect.closeTo(0.4, 5)],
      [6, expect.closeTo(0.3, 5)]
    ])
    expect(dets[0].box).toEqual([360, 360, 440, 440])
    expect(dets[2].box[2]).toBe(1024)
    expect(dets[2].box[1]).toBe(0)
  })

  it('paints only where the mask logit is positive and inside the box', () => {
    // 프로토 4×4, 그림 8×8: 왼쪽 절반이 양수
    const proto = new Float32Array(32 * 16)
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) proto[y * 4 + x] = x < 2 ? 1 : -1
    const coef = new Float32Array(32)
    coef[0] = 1
    const det: Detection = { cls: 1, conf: 0.9, box: [1, 2, 6.5, 5], coef }
    const mask = detectionMask(det, proto, 4, 4, 8, 8)!
    expect(mask).toMatchObject({ x: 1, y: 2, width: 6, height: 3 })
    const row = Array.from(mask.data.subarray(0, 6))
    // 그림 x 1~3은 양수 쪽, 4부터 음수 쪽 (가운데에서 0을 지남)
    expect(row).toEqual([1, 1, 1, 0, 0, 0])
    expect(detectionMask({ ...det, coef: new Float32Array(32) }, proto, 4, 4, 8, 8)).toBeNull()
  })

  it('drops detections that sit on an existing white bar, and keeps only the parts to paint', () => {
    // 8×8 그림 — 왼쪽 위 4×4는 흰색, 나머지는 살색
    const rgb = new Uint8Array(8 * 8 * 3)
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 8; x++)
        rgb.set(x < 4 && y < 4 ? [250, 248, 247] : [230, 180, 160], (y * 8 + x) * 3)
    const white: MaskRegion = { x: 0, y: 0, width: 4, height: 4, data: new Uint8Array(16).fill(1) }
    const skin: MaskRegion = { x: 4, y: 4, width: 4, height: 4, data: new Uint8Array(16).fill(1) }
    expect(mostlyWhite(white, rgb, 8)).toBe(true)
    expect(mostlyWhite(skin, rgb, 8)).toBe(false)

    // 프로토 전체 양수 — 상자 안 전부가 마스크
    const proto = new Float32Array(32 * 16).fill(0)
    proto.fill(1, 0, 16)
    const out = fakeOutput([
      { cx: 2.5, cy: 2.5, w: 5, h: 5, cls: 1, score: 0.9 }, // 흰 막대 위
      { cx: 7.5, cy: 7.5, w: 5, h: 5, cls: 2, score: 0.8 }, // 살색
      { cx: 7.5, cy: 2.5, w: 5, h: 5, cls: 0, score: 0.7 } // 유두 — 칠하지 않는 부위
    ])
    const result = decodeAuto(out, 3, proto, 4, 4, letterboxOf(8, 8, 10), rgb, 8, 8)
    expect(result.whiteSkipped).toBe(1)
    expect(result.found.map((f) => f.cls)).toEqual([2])
  })

  it('grows a region by a disk and stays inside the picture', () => {
    const one: MaskRegion = { x: 5, y: 5, width: 1, height: 1, data: Uint8Array.of(1) }
    const grown = dilate(one, 2, 8, 8)
    expect(grown).toMatchObject({ x: 3, y: 3, width: 5, height: 5 })
    const alpha = unionAlpha([grown], 8, 8)
    const painted = (x: number, y: number): boolean => alpha[y * 8 + x] === 255
    expect(painted(5, 3) && painted(3, 5) && painted(7, 5)).toBe(true)
    expect(painted(3, 3)).toBe(false) // 원판 바깥 모서리
    expect(dilate(one, 0, 8, 8)).toBe(one)
  })
})

describe('custom: auto censor tags', () => {
  it('reads a comma list and falls back to censored', () => {
    expect(parseTags('')).toEqual(['censored'])
    expect(parseTags(null)).toEqual(['censored'])
    expect(parseTags(' Censored , bar censor,censored ')).toEqual(['censored', 'bar censor'])
  })

  it('matches whole words only', () => {
    const tags = ['censored']
    expect(hasTag('1girl, penis censored, nude', tags)).toBe(true)
    expect(hasTag('1.2::censored::, 1girl', tags)).toBe(true)
    expect(hasTag('CENSORED', tags)).toBe(true)
    expect(hasTag('1girl, uncensored', tags)).toBe(false)
    expect(hasTag('censoredness', tags)).toBe(false)
    expect(hasTag('bar_censor', ['bar censor'])).toBe(true)
    expect(hasTag('bar censor', ['bar_censor'])).toBe(true)
  })

  it('looks at the positive prompt only', () => {
    const payload = JSON.stringify({
      input: '1girl, nude',
      parameters: {
        negative_prompt: 'censored',
        v4_prompt: {
          caption: {
            base_caption: 'base, penis censored',
            char_captions: [{ char_caption: 'girl' }]
          }
        },
        v4_negative_prompt: { caption: { base_caption: 'censored', char_captions: [] } }
      }
    })
    const prompt = positivePrompt(payload)
    expect(prompt).toContain('base, penis censored')
    expect(prompt).toContain('girl')
    expect(
      hasTag(
        positivePrompt(JSON.stringify({ input: 'x', parameters: { negative_prompt: 'censored' } })),
        ['censored']
      )
    ).toBe(false)
    expect(positivePrompt('not json')).toBe('')
    expect(positivePrompt(null)).toBe('')
  })
})

describe('custom: auto censor padding steps', () => {
  it('steps by one when small and two when large, within the limits', () => {
    expect(stepPad(3, true)).toBe(4)
    expect(stepPad(6, true)).toBe(8)
    expect(stepPad(8, false)).toBe(6)
    expect(stepPad(6, false)).toBe(5)
    expect(stepPad(AUTO_PAD_MIN, false)).toBe(AUTO_PAD_MIN)
    expect(stepPad(AUTO_PAD_MAX, true)).toBe(AUTO_PAD_MAX)
  })
})
