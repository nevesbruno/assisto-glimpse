import { describe, expect, it } from 'vitest'
import { ORCHESTRATION_LINK_REQUEST_TTL_MS } from '../../../../../src/contexts/orchestration/domain/agentLink'
import { createExecutorLink } from '../../../../../src/contexts/orchestration/domain/agentLink'
import { bootedHarness, orchestratorPrincipal, USER, uuidFrom } from './fakes'

const EXECUTOR = 'exec-api'

async function harnessWithTarget(title = 'API') {
  const harness = await bootedHarness()
  harness.nodes.set(EXECUTOR, { nodeId: EXECUTOR, provider: 'codex', title })
  return harness
}

const request = (overrides: Record<string, unknown> = {}) => ({
  requestId: uuidFrom('request-1'),
  to: EXECUTOR,
  reason: 'preciso da API',
  ...overrides,
})

const linkRow = (harness: Awaited<ReturnType<typeof harnessWithTarget>>, id: string) =>
  harness.links.rows.get(id)

describe('requestLink (orch.link.request)', () => {
  it('creates a requested link, starts nothing and answers linkId, state and duplicate', async () => {
    const harness = await harnessWithTarget()
    const result = await harness.service.requestLink(orchestratorPrincipal(), request())
    expect(result).toEqual({ linkId: expect.any(String), state: 'requested', duplicate: false })
    expect(linkRow(harness, result.linkId)).toMatchObject({
      state: 'requested',
      origin: 'conversation_request',
      requestReason: 'preciso da API',
      requestedAt: harness.clock.current.toISOString(),
      orchestratorNodeId: 'orq',
      executorNodeId: EXECUTOR,
      revision: 1,
    })
    expect(harness.starts).toEqual([])
    expect(harness.tuiLaunches).toEqual([])
    expect(harness.published).toEqual([1])
  })

  it('dedupes the same pair and keeps one row, including two concurrent calls', async () => {
    const harness = await harnessWithTarget()
    const principal = orchestratorPrincipal()
    const [first, second] = await Promise.all([
      harness.service.requestLink(principal, request()),
      harness.service.requestLink(principal, request({ requestId: uuidFrom('request-2') })),
    ])
    expect(first.linkId).toBe(second.linkId)
    expect([first.duplicate, second.duplicate].sort()).toEqual([false, true])
    expect(harness.links.rows.size).toBe(1)
    expect(harness.links.rows.get(first.linkId)?.state).toBe('requested')
  })

  it('dedupes the requested pair even when another orchestrator has the executor active', async () => {
    const harness = await harnessWithTarget()
    const first = await harness.service.requestLink(orchestratorPrincipal(), request())
    await harness.links.insert(
      createExecutorLink({
        id: 'link-b',
        spaceId: 's1',
        orchestrator: { nodeId: 'orq-b', projectId: 'p1', provider: 'claude-code' },
        executor: { nodeId: EXECUTOR, projectId: 'p1', provider: 'codex' },
        spawnRequestId: null,
        existingLinks: [],
        now: harness.clock.now(),
      }),
    )
    const second = await harness.service.requestLink(
      orchestratorPrincipal(),
      request({ requestId: uuidFrom('request-2') }),
    )
    expect(second).toEqual({ linkId: first.linkId, state: 'requested', duplicate: true })
    const pair = [...harness.links.rows.values()].filter(
      link => link.orchestratorNodeId === 'orq' && link.executorNodeId === EXECUTOR,
    )
    expect(pair).toHaveLength(1)
  })

  it('dedupes that pair under two concurrent calls while the executor is active elsewhere', async () => {
    const harness = await harnessWithTarget()
    const first = await harness.service.requestLink(orchestratorPrincipal(), request())
    await harness.links.insert(
      createExecutorLink({
        id: 'link-b',
        spaceId: 's1',
        orchestrator: { nodeId: 'orq-b', projectId: 'p1', provider: 'claude-code' },
        executor: { nodeId: EXECUTOR, projectId: 'p1', provider: 'codex' },
        spawnRequestId: null,
        existingLinks: [],
        now: harness.clock.now(),
      }),
    )
    const results = await Promise.all([
      harness.service.requestLink(orchestratorPrincipal(), request()),
      harness.service.requestLink(
        orchestratorPrincipal(),
        request({ requestId: uuidFrom('request-2') }),
      ),
    ])
    expect(results.map(result => [result.linkId, result.duplicate])).toEqual([
      [first.linkId, true],
      [first.linkId, true],
    ])
    const pair = [...harness.links.rows.values()].filter(
      link => link.orchestratorNodeId === 'orq' && link.executorNodeId === EXECUTOR,
    )
    expect(pair).toHaveLength(1)
  })

  it('resolves the target by exact title inside the orchestrator project', async () => {
    const harness = await harnessWithTarget('API')
    harness.nodes.set('exec-other', {
      nodeId: 'exec-other',
      provider: 'opencode',
      title: 'API',
      projectId: 'p2',
    })
    const result = await harness.service.requestLink(
      orchestratorPrincipal(),
      request({ to: 'API' }),
    )
    expect(linkRow(harness, result.linkId)?.executorNodeId).toBe(EXECUTOR)
  })

  it('an ambiguous title returns common.invalid_input with candidates and inserts nothing', async () => {
    const harness = await harnessWithTarget('API')
    harness.nodes.set('exec-b', { nodeId: 'exec-b', provider: 'opencode', title: 'API' })
    const error = await harness.service
      .requestLink(orchestratorPrincipal(), request({ to: 'API' }))
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'common.invalid_input' })
    expect((error as { details?: { candidates?: unknown } }).details?.candidates).toEqual([
      { id: EXECUTOR, title: 'API', provider: 'codex' },
      { id: 'exec-b', title: 'API', provider: 'opencode' },
    ])
    expect(harness.links.rows.size).toBe(0)
  })

  it('a missing target returns common.invalid_input with an empty candidate list', async () => {
    const harness = await harnessWithTarget()
    const error = await harness.service
      .requestLink(orchestratorPrincipal(), request({ to: 'ghost' }))
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'common.invalid_input',
      details: { candidates: [] },
    })
    expect(harness.links.rows.size).toBe(0)
  })

  it('refuses a principal that is not an orchestrator and the user', async () => {
    const harness = await harnessWithTarget()
    const asExecutor = { ...orchestratorPrincipal('other'), provider: 'codex' }
    await expect(harness.service.requestLink(asExecutor, request())).rejects.toMatchObject({
      code: 'orch.forbidden',
    })
    await expect(harness.service.requestLink(USER, request())).rejects.toMatchObject({
      code: 'orch.forbidden',
    })
    expect(harness.links.rows.size).toBe(0)
  })

  it('refuses peer until F3-05 and keeps the kind field for later', async () => {
    const harness = await harnessWithTarget()
    await expect(
      harness.service.requestLink(orchestratorPrincipal(), request({ kind: 'peer' })),
    ).rejects.toMatchObject({ code: 'common.invalid_input' })
    expect(harness.links.rows.size).toBe(0)
    expect(
      await harness.service.requestLink(orchestratorPrincipal(), request({ kind: 'executor' })),
    ).toMatchObject({ state: 'requested' })
  })

  it('keeps L2: a foreign project and a claude-code target are link_invalid', async () => {
    const harness = await harnessWithTarget()
    harness.nodes.set('exec-p2', {
      nodeId: 'exec-p2',
      provider: 'codex',
      title: 'x',
      projectId: 'p2',
    })
    harness.nodes.set('exec-claude', { nodeId: 'exec-claude', provider: 'claude-code', title: 'y' })
    await expect(
      harness.service.requestLink(orchestratorPrincipal(), request({ to: 'exec-p2' })),
    ).rejects.toMatchObject({ code: 'orch.link_invalid' })
    await expect(
      harness.service.requestLink(orchestratorPrincipal(), request({ to: 'exec-claude' })),
    ).rejects.toMatchObject({ code: 'orch.link_invalid' })
    expect(harness.links.rows.size).toBe(0)
  })
})

describe('expireRequestedLinks', () => {
  it('closes only the requests at or past the TTL and publishes one revision', async () => {
    const harness = await harnessWithTarget()
    const principal = orchestratorPrincipal()
    const old = await harness.service.requestLink(principal, request())
    harness.clock.current = new Date(
      harness.clock.current.getTime() + ORCHESTRATION_LINK_REQUEST_TTL_MS - 1,
    )
    harness.nodes.set('exec-fresh', { nodeId: 'exec-fresh', provider: 'codex', title: 'fresh' })
    const fresh = await harness.service.requestLink(principal, request({ to: 'exec-fresh' }))

    harness.clock.current = new Date(harness.clock.current.getTime() + 1)
    await harness.service.expireRequestedLinks()

    expect(linkRow(harness, old.linkId)).toMatchObject({
      state: 'closed',
      closeReason: 'expired',
    })
    expect(linkRow(harness, fresh.linkId)?.state).toBe('requested')
    expect(harness.published).toEqual([1, 2, 3])
  })

  it('runs in finishBoot, so a request older than the TTL never waits for a click', async () => {
    const harness = await harnessWithTarget()
    const result = await harness.service.requestLink(orchestratorPrincipal(), request())
    harness.clock.current = new Date(
      harness.clock.current.getTime() + ORCHESTRATION_LINK_REQUEST_TTL_MS,
    )
    const restarted = harness.restart()
    await restarted.finishBoot()
    expect(linkRow(harness, result.linkId)).toMatchObject({
      state: 'closed',
      closeReason: 'expired',
    })
  })
})
