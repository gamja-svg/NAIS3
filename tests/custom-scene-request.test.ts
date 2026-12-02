import { describe, expect, it } from 'vitest'
import { planSceneRenames, renamePlanOk } from '../src/shared/custom-scene-request'

// [custom] 요청 파일로 씬 이름 바꾸기: 끝난 뒤 이름으로 겹침을 본다

const scenes = ['001', '002', '003', '메모'].map((name, i) => ({ id: i + 1, name }))

describe('custom: scene rename plan', () => {
  it('allows swaps and shifts', () => {
    const plan = planSceneRenames(scenes, [
      { from: '001', to: '002' },
      { from: '002', to: '001' },
      { from: '003', to: ' 010 ' }
    ])
    expect(renamePlanOk(plan)).toBe(true)
    expect(plan.changes).toEqual([
      { id: 1, from: '001', to: '002' },
      { id: 2, from: '002', to: '001' },
      { id: 3, from: '003', to: '010' }
    ])
  })

  it('skips a rename to the same name', () => {
    expect(planSceneRenames(scenes, [{ from: '001', to: '001' }]).changes).toEqual([])
  })

  it('reports missing, repeated and colliding names', () => {
    const plan = planSceneRenames(
      [...scenes, { id: 9, name: '메모' }],
      [
        { from: '001', to: '003' },
        { from: '404', to: '405' },
        { from: '메모', to: 'x' },
        { from: '002', to: '020' },
        { from: '002', to: '021' }
      ]
    )
    expect(renamePlanOk(plan)).toBe(false)
    expect(plan.missing).toEqual(['404'])
    expect(plan.ambiguous).toEqual(['메모', '002'])
    expect(plan.conflicts).toEqual(['003'])
  })
})
