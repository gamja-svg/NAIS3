/** [custom] 딸깍 검열 — 화면과 메인이 같이 쓰는 설정 값 */

/** 칠 여유(px) 설정 키 — 찾은 자리를 원판 모양으로 이만큼 넓혀 칠한다 */
export const AUTO_PAD_KEY = 'custom_censor_auto_pad'
export const AUTO_PAD_DEFAULT = 3
export const AUTO_PAD_MIN = 0
export const AUTO_PAD_MAX = 20

/** 칠 여유 한 칸 — 작을 때는 1씩, 크면 2씩 */
export function stepPad(pad: number, bigger: boolean): number {
  const step = (bigger ? pad : pad - 1) >= 6 ? 2 : 1
  return Math.min(AUTO_PAD_MAX, Math.max(AUTO_PAD_MIN, pad + (bigger ? step : -step)))
}
