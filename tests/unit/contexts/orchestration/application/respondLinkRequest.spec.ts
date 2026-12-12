import { describe, expect, it } from 'vitest'
import {
  createExecutorLink,
  ORCHESTRATION_LINK_REQUEST_TTL_MS,
} from '../../../../../src/contexts/orchestration/domain/agentLink'
import { bootedHarness, codedError, orchestratorPrincipal, USER, uuidFrom } from './fakes'

const EXECUTOR = 'exec-api'

async function requested() {
  const harness = await bootedHarness()
  harness.nodes.set(EXECUTOR, {
    nodeId: EXECUTOR,
    provider: 'codex',
    title: 'API',
    sessionRef: 'sess-1',
  })
  const created = await harness.service.requestLink(orchestratorPrincipal(), {
    requestId: uuidFrom('request-1'),
    to: EXECUTOR,
    reason: 'preciso da API',
  })
  return { harness, linkId: created.linkId }
}

describe('respondLinkRequest (orch.link.respond)', () => {
  it('accept before the TTL activates the link, starts the service and relaunches the TUI', async () => {
    const { harness, linkId } = await requested()
    const result = await harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' })
    await harness.service.whenIdle()
    expect(result).toEqual({ linkId, state: 'active' })
    expect(harness.links.rows.get(linkId)).toMatchObject({
      state: 'active',
      closeReason: null,
      executorSessionRef: 'sess-1',
    })
    expect(harness.starts).toHaveLength(1)
    expect(harness.tuiRelaunches).toEqual([EXECUTOR])
    expect(harness.service.healthOf(EXECUTOR)).toBe('ready')
  })

  it('accepting one request leaves another request untouched', async () => {
    const { harness, linkId } = await requested()
    harness.nodes.set('exec-other', { nodeId: 'exec-other', provider: 'codex', title: 'other' })
    const other = await harness.service.requestLink(orchestratorPrincipal(), {
      requestId: uuidFrom('request-2'),
      to: 'exec-other',
      reason: 'outro',
    })
    const before = harness.links.rows.get(other.linkId)
    await harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' })
    await harness.service.whenIdle()
    expect(harness.links.rows.get(other.linkId)).toEqual(before)
    expect(harness.links.rows.get(other.linkId)?.state).toBe('requested')
    expect(harness.starts).toHaveLength(1)
  })

  it('decline closes with declined and starts nothing', async () => {
    const { harness, linkId } = await requested()
    const result = await harness.service.respondLinkRequest(USER, { linkId, decision: 'decline' })
    expect(result).toEqual({ linkId, state: 'closed' })
    expect(harness.links.rows.get(linkId)).toMatchObject({
      state: 'closed',
      closeReason: 'declined',
    })
    expect(harness.starts).toEqual([])
  })

  it('a request at or past 30 minutes closes with expired and never activates', async () => {
    const { harness, linkId } = await requested()
    harness.clock.current = new Date(
      harness.clock.current.getTime() + ORCHESTRATION_LINK_REQUEST_TTL_MS,
    )
    await expect(
      harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' }),
    ).rejects.toMatchObject({
      code: 'orch.link_invalid',
      details: { reason: 'expired' },
    })
    expect(harness.links.rows.get(linkId)).toMatchObject({
      state: 'closed',
      closeReason: 'expired',
    })
    expect(harness.starts).toEqual([])
  })

  it('declining an expired request also records expired, never declined', async () => {
    const { harness, linkId } = await requested()
    harness.clock.current = new Date(
      harness.clock.current.getTime() + ORCHESTRATION_LINK_REQUEST_TTL_MS + 1,
    )
    await expect(
      harness.service.respondLinkRequest(USER, { linkId, decision: 'decline' }),
    ).rejects.toMatchObject({ code: 'orch.link_invalid', details: { reason: 'expired' } })
    expect(harness.links.rows.get(linkId)?.closeReason).toBe('expired')
  })

  it('a repeated respond over an active link is link_invalid without side effects', async () => {
    const { harness, linkId } = await requested()
    await harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' })
    await expect(
      harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' }),
    ).rejects.toMatchObject({ code: 'orch.link_invalid', details: { state: 'active' } })
    expect(harness.starts).toHaveLength(1)
  })

  it('a respond over a closed link is link_invalid without side effects', async () => {
    const { harness, linkId } = await requested()
    await harness.service.respondLinkRequest(USER, { linkId, decision: 'decline' })
    await expect(
      harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' }),
    ).rejects.toMatchObject({ code: 'orch.link_invalid', details: { state: 'closed' } })
    expect(harness.starts).toEqual([])
  })

  it('accept revalidates L1 in the same exclusive section', async () => {
    const { harness, linkId } = await requested()
    const active = createExecutorLink({
      id: 'link-other',
      spaceId: 's1',
      orchestrator: { nodeId: 'orq-2', projectId: 'p1', provider: 'claude-code' },
      executor: { nodeId: EXECUTOR, projectId: 'p1', provider: 'codex' },
      spawnRequestId: null,
      existingLinks: [],
      now: harness.clock.now(),
    })
    await harness.links.insert(active)
    await expect(
      harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' }),
    ).rejects.toMatchObject({ code: 'orch.link_invalid' })
    expect(harness.links.rows.get(linkId)?.state).toBe('requested')
    expect(harness.starts).toEqual([])
  })

  it('a service failure closes the accepted link as spawn_failed', async () => {
    const { harness, linkId } = await requested()
    harness.failNextStart.error = codedError('executor.start_failed')
    await expect(
      harness.service.respondLinkRequest(USER, { linkId, decision: 'accept' }),
    ).rejects.toMatchObject({ code: 'orch.executor_unavailable' })
    expect(harness.links.rows.get(linkId)).toMatchObject({
      state: 'closed',
      closeReason: 'spawn_failed',
    })
    expect(harness.tuiRelaunches).toEqual([])
  })

  it('an agent cannot respond, even the orchestrator that requested', async () => {
    const { harness, linkId } = await requested()
    await expect(
      harness.service.respondLinkRequest(orchestratorPrincipal(), {
        linkId,
        decision: 'accept',
      }),
    ).rejects.toMatchObject({ code: 'orch.forbidden' })
    expect(harness.starts).toEqual([])
  })

  it('an unknown link is orch.not_linked', async () => {
    const { harness } = await requested()
    await expect(
      harness.service.respondLinkRequest(USER, {
        linkId: uuidFrom('missing'),
        decision: 'accept',
      }),
    ).rejects.toMatchObject({ code: 'orch.not_linked' })
  })
})
