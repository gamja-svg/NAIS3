/**
 * [custom] 다시 뽑아도 대표 유지 (keepCover).
 *
 * 씬의 대표 그림은 `고정한 그림, 없으면 가장 최근 그림`이다(즐겨찾기는 대표와 상관없음). 고정은 scenes/repo의
 * custom_scene_cover에 있다.
 * - 요청·씬 JSON·MCP의 `keepCover: true` — 그 씬들의 지금 대표를 sticky로 고정한다(새로 뽑아도 남음).
 * - 프리셋 기본값 (`custom_preset_keep_cover`) — 그 프리셋의 씬은 어느 길로 뽑든 저장 직전에 sticky로 고정한다.
 * - 그 밖의 고정(setCover·되돌리기)은 그 씬에 새 그림이 생기면 풀린다.
 */
export {
  beforeSceneImageSave as keepCoverBeforeSave,
  isPresetKeepCover,
  pinCovers,
  setPresetKeepCover,
  unpinSceneCovers
} from '../scenes/repo'
