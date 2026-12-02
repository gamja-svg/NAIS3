/**
 * [custom] 요청 파일로 씬 이름(에셋 번호)을 한꺼번에 바꾸는 계획.
 * 서로 맞바꾸기·한 칸씩 밀기도 한 번에 되도록 끝난 뒤의 이름으로 겹침을 본다.
 * 하나라도 문제가 있으면 아무것도 바꾸지 않는다.
 */
export interface SceneRenamePlan {
  changes: { id: number; from: string; to: string }[]
  /** 그 이름의 씬이 없음 */
  missing: string[]
  /** 그 이름의 씬이 여러 개 (또는 요청에 같은 from이 두 번) */
  ambiguous: string[]
  /** 바꾼 뒤 이름이 다른 씬과 겹침 */
  conflicts: string[]
}

const key = (name: string): string => name.normalize('NFC').trim()

export function planSceneRenames(
  scenes: { id: number; name: string }[],
  pairs: { from: string; to: string }[]
): SceneRenamePlan {
  const plan: SceneRenamePlan = { changes: [], missing: [], ambiguous: [], conflicts: [] }
  const seen = new Set<string>()
  for (const pair of pairs) {
    const from = key(pair.from)
    const to = key(pair.to)
    const found = scenes.filter((s) => key(s.name) === from)
    if (seen.has(from) || found.length > 1) plan.ambiguous.push(from)
    else if (found.length === 0) plan.missing.push(from)
    else if (to !== from) plan.changes.push({ id: found[0].id, from, to })
    seen.add(from)
  }
  const renamed = new Map(plan.changes.map((c) => [c.id, c.to]))
  const counts = new Map<string, number>()
  for (const scene of scenes) {
    const name = renamed.get(scene.id) ?? key(scene.name)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  for (const change of plan.changes)
    if ((counts.get(change.to) ?? 0) > 1 && !plan.conflicts.includes(change.to))
      plan.conflicts.push(change.to)
  return plan
}

/** 계획대로 바꿔도 되는지 */
export const renamePlanOk = (plan: SceneRenamePlan): boolean =>
  plan.missing.length === 0 && plan.ambiguous.length === 0 && plan.conflicts.length === 0
