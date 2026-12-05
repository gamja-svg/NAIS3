/**
 * [custom] 딸깍 검열 — 학습한 감지 모델(YOLO 분할, ONNX)의 입력을 만들고 출력을 칠할 자리로 푼다.
 *
 * 계산 순서는 ultralytics의 predict(retina_masks)와 같게 맞췄다 (검열학습 방의 ref_decode.py로 확인한 순서):
 * 레터박스(1280, 빈 곳 114, 이중선형) → 앵커마다 가장 높은 클래스 → 클래스별 NMS(IoU 0.7) → 상자를 그림 좌표로 →
 * 마스크(계수 · 프로토, 여백 잘라 이중선형 확대, 상자 안만, logit > 0).
 * 그 뒤 칠할 부위만 남기고, 이미 흰 막대 가장자리를 잡은 감지는 버리고, 원판 모양으로 조금 넓힌다.
 * 모델·파일은 다루지 않는다 (시험하기 쉽게).
 */

export const AUTO_SIZE = 1280
export const AUTO_CLASSES = [
  'nipples',
  'pussy',
  'anus',
  'penis',
  'cross-section',
  'x-ray',
  'testicles'
] as const
/** 칠할 부위 — 성기·항문·음경·고환 (유두는 가리지 않는다) */
export const AUTO_TARGETS: ReadonlySet<number> = new Set([1, 2, 3, 6])
export const AUTO_MASK_COEFS = 32
/** 출력 한 줄 = 상자 4 + 클래스 7 + 마스크 계수 32 */
export const AUTO_CHANNELS = 4 + AUTO_CLASSES.length + AUTO_MASK_COEFS
export const AUTO_CONF = 0.15
export const AUTO_IOU = 0.7
export const AUTO_MAX_DET = 300
const MAX_NMS = 30000
/** 클래스별 NMS를 한꺼번에 하려고 상자를 클래스마다 이만큼 떨어뜨린다 (ultralytics max_wh) */
const CLASS_OFFSET = 7680
/** 태그가 없는 씬에서 '의심'으로 올리는 확신도 */
export const AUTO_SUSPECT = 0.35
const LETTERBOX_FILL = 114

/** 파이썬 round — 딱 반이면 짝수 쪽으로 (ultralytics 레터박스 크기가 이 규칙을 따른다) */
export function pyRound(x: number): number {
  const floor = Math.floor(x)
  const diff = x - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

export interface Letterbox {
  /** 키운 비율 */
  r: number
  /** 키운 그림 크기 */
  nw: number
  nh: number
  /** 키운 그림을 놓는 자리 */
  left: number
  top: number
}

export function letterboxOf(width: number, height: number, size = AUTO_SIZE): Letterbox {
  const r = Math.min(size / height, size / width)
  const nw = pyRound(width * r)
  const nh = pyRound(height * r)
  return { r, nw, nh, left: pyRound((size - nw) / 2 - 0.1), top: pyRound((size - nh) / 2 - 0.1) }
}

interface Axis {
  i0: Int32Array
  i1: Int32Array
  f: Float32Array
}

/** 이중선형 샘플 위치 (가운데 맞춤, 끝은 끝 픽셀로) — cv2 INTER_LINEAR·torch align_corners=False와 같다 */
function sampleAxis(src: number, dst: number, scale = src / dst): Axis {
  const i0 = new Int32Array(dst)
  const i1 = new Int32Array(dst)
  const f = new Float32Array(dst)
  for (let d = 0; d < dst; d++) {
    const s = (d + 0.5) * scale - 0.5
    let a = Math.floor(s)
    let t = s - a
    if (a < 0) {
      a = 0
      t = 0
    }
    if (a >= src - 1) {
      a = src - 1
      t = 0
    }
    i0[d] = a
    i1[d] = Math.min(a + 1, src - 1)
    f[d] = t
  }
  return { i0, i1, f }
}

/**
 * RGB(3채널) 그림을 레터박스로 키워 모델 입력(1×3×size×size, 0~1)으로 만든다.
 * 키운 값은 cv2처럼 0~255 정수로 반올림한 뒤 255로 나눈다.
 */
export function letterboxInput(
  rgb: Uint8Array,
  width: number,
  height: number,
  box: Letterbox,
  size = AUTO_SIZE
): Float32Array {
  const plane = size * size
  const out = new Float32Array(3 * plane).fill(LETTERBOX_FILL / 255)
  const xs = sampleAxis(width, box.nw)
  const ys = sampleAxis(height, box.nh)
  const stride = width * 3
  for (let y = 0; y < box.nh; y++) {
    const row0 = ys.i0[y] * stride
    const row1 = ys.i1[y] * stride
    const fy = ys.f[y]
    const o = (box.top + y) * size + box.left
    for (let x = 0; x < box.nw; x++) {
      const a = xs.i0[x] * 3
      const b = xs.i1[x] * 3
      const fx = xs.f[x]
      for (let c = 0; c < 3; c++) {
        const p00 = rgb[row0 + a + c]
        const p01 = rgb[row0 + b + c]
        const p10 = rgb[row1 + a + c]
        const p11 = rgb[row1 + b + c]
        const top = p00 + (p01 - p00) * fx
        const bottom = p10 + (p11 - p10) * fx
        out[c * plane + o + x] = Math.round(top + (bottom - top) * fy) / 255
      }
    }
  }
  return out
}

export interface Detection {
  /** AUTO_CLASSES 번호 */
  cls: number
  conf: number
  /** 그림 좌표 x1, y1, x2, y2 (그림 안으로 자름) */
  box: [number, number, number, number]
  /** 마스크 계수 32개 */
  coef: Float32Array
}

type Box = [number, number, number, number]

function iou(a: Box, b: Box): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  if (w <= 0 || h <= 0) return 0
  const inter = w * h
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)
}

/**
 * 출력 output0([1, 43, anchors])을 감지 목록으로 — 확신도 순, 클래스별 NMS 뒤.
 * 칠할 부위가 아닌 클래스도 넣는다 (NMS는 모든 클래스로 하고, 고르는 건 쓰는 쪽에서).
 */
export function decodeDetections(
  out0: Float32Array,
  anchors: number,
  box: Letterbox,
  width: number,
  height: number,
  conf = AUTO_CONF
): Detection[] {
  const nc = AUTO_CLASSES.length
  const candidates: { i: number; cls: number; conf: number }[] = []
  for (let i = 0; i < anchors; i++) {
    let best = 0
    let score = out0[4 * anchors + i]
    for (let c = 1; c < nc; c++) {
      const s = out0[(4 + c) * anchors + i]
      if (s > score) {
        score = s
        best = c
      }
    }
    if (score > conf) candidates.push({ i, cls: best, conf: score })
  }
  candidates.sort((a, b) => b.conf - a.conf)
  if (candidates.length > MAX_NMS) candidates.length = MAX_NMS
  const boxes = candidates.map(({ i, cls }): Box => {
    const cx = out0[i]
    const cy = out0[anchors + i]
    const w = out0[2 * anchors + i]
    const h = out0[3 * anchors + i]
    const offset = cls * CLASS_OFFSET
    return [cx - w / 2 + offset, cy - h / 2 + offset, cx + w / 2 + offset, cy + h / 2 + offset]
  })
  const suppressed = new Uint8Array(candidates.length)
  const out: Detection[] = []
  for (let a = 0; a < candidates.length && out.length < AUTO_MAX_DET; a++) {
    if (suppressed[a]) continue
    for (let b = a + 1; b < candidates.length; b++)
      if (!suppressed[b] && iou(boxes[a], boxes[b]) > AUTO_IOU) suppressed[b] = 1
    const { i, cls, conf: score } = candidates[a]
    const offset = cls * CLASS_OFFSET
    const clip = (v: number, max: number): number => Math.min(max, Math.max(0, v))
    const [x1, y1, x2, y2] = boxes[a]
    const coef = new Float32Array(AUTO_MASK_COEFS)
    for (let k = 0; k < AUTO_MASK_COEFS; k++) coef[k] = out0[(4 + nc + k) * anchors + i]
    out.push({
      cls,
      conf: score,
      box: [
        clip((x1 - offset - box.left) / box.r, width),
        clip((y1 - offset - box.top) / box.r, height),
        clip((x2 - offset - box.left) / box.r, width),
        clip((y2 - offset - box.top) / box.r, height)
      ],
      coef
    })
  }
  return out
}

/** 그림 좌표의 네모 칸과 그 안의 칠할 자리 (1 = 칠함) */
export interface MaskRegion {
  x: number
  y: number
  width: number
  height: number
  data: Uint8Array
}

/**
 * 감지 하나의 마스크 — 프로토(output1, [1, 32, ph, pw])에 계수를 곱하고, 레터박스 여백을 잘라 그림 크기로
 * 이중선형 확대해서 상자 안의 logit > 0 자리. 상자 둘레만 계산한다. 칠할 자리가 없으면 null.
 */
export function detectionMask(
  det: Detection,
  proto: Float32Array,
  protoH: number,
  protoW: number,
  width: number,
  height: number
): MaskRegion | null {
  const gain = Math.min(protoH / height, protoW / width)
  const padX = (protoW - width * gain) / 2
  const padY = (protoH - height * gain) / 2
  const top = Math.trunc(padY)
  const left = Math.trunc(padX)
  const cropH = Math.trunc(protoH - padY) - top
  const cropW = Math.trunc(protoW - padX) - left
  // 상자 안 = x1 <= x < x2 인 정수 픽셀
  const x0 = Math.ceil(det.box[0])
  const x1 = Math.ceil(det.box[2])
  const y0 = Math.ceil(det.box[1])
  const y1 = Math.ceil(det.box[3])
  const w = x1 - x0
  const h = y1 - y0
  if (w <= 0 || h <= 0) return null
  const xs = sampleAxis(cropW, width, cropW / width)
  const ys = sampleAxis(cropH, height, cropH / height)
  // 필요한 프로토 칸만 계산한다
  const px0 = xs.i0[x0]
  const px1 = xs.i1[x1 - 1]
  const py0 = ys.i0[y0]
  const py1 = ys.i1[y1 - 1]
  const lw = px1 - px0 + 1
  const lh = py1 - py0 + 1
  const logits = new Float64Array(lw * lh)
  const plane = protoH * protoW
  for (let k = 0; k < AUTO_MASK_COEFS; k++) {
    const c = det.coef[k]
    if (c === 0) continue
    const base = k * plane
    for (let yy = 0; yy < lh; yy++) {
      const row = base + (top + py0 + yy) * protoW + left + px0
      const o = yy * lw
      for (let xx = 0; xx < lw; xx++) logits[o + xx] += c * proto[row + xx]
    }
  }
  const data = new Uint8Array(w * h)
  let any = false
  for (let y = 0; y < h; y++) {
    const r0 = (ys.i0[y0 + y] - py0) * lw
    const r1 = (ys.i1[y0 + y] - py0) * lw
    const fy = ys.f[y0 + y]
    for (let x = 0; x < w; x++) {
      const a = xs.i0[x0 + x] - px0
      const b = xs.i1[x0 + x] - px0
      const fx = xs.f[x0 + x]
      const upper = logits[r0 + a] + (logits[r0 + b] - logits[r0 + a]) * fx
      const lower = logits[r1 + a] + (logits[r1 + b] - logits[r1 + a]) * fx
      if (upper + (lower - upper) * fy > 0) {
        data[y * w + x] = 1
        any = true
      }
    }
  }
  return any ? { x: x0, y: y0, width: w, height: h, data } : null
}

/**
 * 이미 흰 막대 가장자리를 잡은 감지인지 — 칠할 자리의 절반 이상이 흰색 근처
 * (가장 어두운 채널 > 200, 채널 차이 < 25).
 */
export function mostlyWhite(region: MaskRegion, rgb: Uint8Array, width: number): boolean {
  let total = 0
  let white = 0
  for (let y = 0; y < region.height; y++)
    for (let x = 0; x < region.width; x++) {
      if (!region.data[y * region.width + x]) continue
      total++
      const i = ((region.y + y) * width + region.x + x) * 3
      const lo = Math.min(rgb[i], rgb[i + 1], rgb[i + 2])
      const hi = Math.max(rgb[i], rgb[i + 1], rgb[i + 2])
      if (lo > 200 && hi - lo < 25) white++
    }
  return total > 0 && white * 2 >= total
}

/** 칠할 자리를 원판 모양으로 pad만큼 넓힌다 (그림 밖으로는 안 나간다) */
export function dilate(region: MaskRegion, pad: number, width: number, height: number): MaskRegion {
  if (pad <= 0) return region
  const x0 = Math.max(0, region.x - pad)
  const y0 = Math.max(0, region.y - pad)
  const x1 = Math.min(width, region.x + region.width + pad)
  const y1 = Math.min(height, region.y + region.height + pad)
  const w = x1 - x0
  const h = y1 - y0
  const data = new Uint8Array(w * h)
  const disk: [number, number][] = []
  for (let dy = -pad; dy <= pad; dy++)
    for (let dx = -pad; dx <= pad; dx++) if (dx * dx + dy * dy <= pad * pad) disk.push([dx, dy])
  const at = (x: number, y: number): number =>
    x < 0 || y < 0 || x >= region.width || y >= region.height
      ? 0
      : region.data[y * region.width + x]
  for (let y = 0; y < region.height; y++)
    for (let x = 0; x < region.width; x++) {
      if (!at(x, y)) continue
      const gx = region.x + x
      const gy = region.y + y
      data[(gy - y0) * w + gx - x0] = 1
      // 안쪽 픽셀은 넓혀도 같은 자리 — 가장자리에서만 원판을 찍는다
      if (at(x - 1, y) && at(x + 1, y) && at(x, y - 1) && at(x, y + 1)) continue
      for (const [dx, dy] of disk) {
        const nx = gx + dx
        const ny = gy + dy
        if (nx >= x0 && ny >= y0 && nx < x1 && ny < y1) data[(ny - y0) * w + nx - x0] = 1
      }
    }
  return { x: x0, y: y0, width: w, height: h, data }
}

export interface AutoFound {
  cls: number
  conf: number
  /** 넓히기 전 칠할 자리 (흰색 근처 판정에 쓴 것) */
  region: MaskRegion
}

export interface AutoDecodeResult {
  /** 칠할 부위 중 흰색 근처가 아닌 감지 — 확신도 순 */
  found: AutoFound[]
  /** 흰색 근처라 버린 감지 수 */
  whiteSkipped: number
}

/** 모델 출력 두 개를 칠할 부위 목록으로 (넓히기 전) */
export function decodeAuto(
  out0: Float32Array,
  anchors: number,
  proto: Float32Array,
  protoH: number,
  protoW: number,
  box: Letterbox,
  rgb: Uint8Array,
  width: number,
  height: number,
  conf = AUTO_CONF
): AutoDecodeResult {
  const found: AutoFound[] = []
  let whiteSkipped = 0
  for (const det of decodeDetections(out0, anchors, box, width, height, conf)) {
    if (!AUTO_TARGETS.has(det.cls)) continue
    const region = detectionMask(det, proto, protoH, protoW, width, height)
    if (!region) continue
    if (mostlyWhite(region, rgb, width)) {
      whiteSkipped++
      continue
    }
    found.push({ cls: det.cls, conf: det.conf, region })
  }
  return { found, whiteSkipped }
}

/** 여러 자리를 그림 크기 알파(0/255) 한 장으로 합친다 */
export function unionAlpha(regions: MaskRegion[], width: number, height: number): Uint8Array {
  const alpha = new Uint8Array(width * height)
  for (const r of regions)
    for (let y = 0; y < r.height; y++)
      for (let x = 0; x < r.width; x++)
        if (r.data[y * r.width + x]) alpha[(r.y + y) * width + r.x + x] = 255
  return alpha
}

// ── 태그 ──────────────────────────────────────────────────

export const AUTO_TAG_DEFAULT = 'censored'

/** 대상 태그 칸 — 쉼표로 나눈 여러 태그. 비면 기본값 */
export function parseTags(raw: string | null | undefined): string[] {
  const tags = (raw ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
  return tags.length > 0 ? [...new Set(tags)] : [AUTO_TAG_DEFAULT]
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 프롬프트에 대상 태그가 단어로 들어 있는지 — 'penis censored'처럼 앞에 말이 붙어도 맞고,
 * 'uncensored'처럼 다른 단어의 일부면 아니다. 띄어쓰기와 밑줄은 같게 본다.
 */
export function hasTag(prompt: string, tags: string[]): boolean {
  const text = prompt.toLowerCase()
  return tags.some((tag) => {
    const body = tag
      .split(/[\s_]+/)
      .filter(Boolean)
      .map(escape)
      .join('[\\s_]+')
    return body !== '' && new RegExp(`(^|[^a-z0-9])${body}(?=$|[^a-z0-9])`).test(text)
  })
}

/** 그림의 보낸 요청(payload_json)에서 긍정 프롬프트만 모은다 — 네거티브는 보지 않는다 */
export function positivePrompt(payloadJson: string | null | undefined): string {
  let body: unknown
  try {
    body = JSON.parse(payloadJson ?? '')
  } catch {
    return ''
  }
  if (!body || typeof body !== 'object') return ''
  const parts: string[] = []
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) parts.push(v)
  }
  const root = body as Record<string, unknown>
  add(root.input)
  add(root.prompt)
  const params = root.parameters as Record<string, unknown> | undefined
  const caption = (params?.v4_prompt as Record<string, unknown> | undefined)?.caption as
    Record<string, unknown> | undefined
  add(caption?.base_caption)
  const chars = caption?.char_captions
  if (Array.isArray(chars))
    for (const c of chars) add((c as Record<string, unknown> | null)?.char_caption)
  return parts.join('\n')
}
