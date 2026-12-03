import { describe, expect, it } from 'vitest'
import { orchestrationAttentionResultSchema } from '../../../../../src/shared/contracts/dto/orchestrationAttention'
import { ORCHESTRATION_LINK_REQUEST_TTL_MS } from '../../../../../src/contexts/orchestration/domain/agentLink'
import { bootedHarness, ORCHESTRATOR, orchestratorPrincipal, spawnedHarness, USER } from './fakes'

const H1 = { key: 'k1', event: 'PreToolUse', origin: '/home/u/hook.sh', currentHash: 'hash-1' }
const H2 = { key: 'k2', event: 'Stop', origin: '/home/u/stop.sh', currentHash: 'hash-2' }

const REQUEST_AT = '2026-11-09T12:00:00.000Z'

async function withPendingRequest(reason = 'Review the checkout flow') {
  const harness = await bootedHarness()
  harness.nodes.set('exec-request', {
    nodeId: 'exec-request',
    provider: 'codex',
    title: 'Builder',
  })
  const requested = await harness.service.requestLink(orchestratorPrincipal(), {
    requestId: '33333333-3333-4333-8333-333333333333',
    to: 'exec-request',
    reason,
  })
  await harness.service.whenIdle()
  return { harness, requestLinkId: requested.linkId }
}

async function withPendingApproval(summary = 'rm -rf build') {
  const spawned = await spawnedHarness()
  spawned.runtime.knownApprovals.add('req-1')
  spawned.runtime.emit({
    type: 'approval.requested',
    requestId: 'req-1',
    kind: 'command',
    summary,
    turnRef: 'turn-1',
  })
  await spawned.harness.service.whenIdle()
  return spawned
}

describe('pending attention', () => {
  it('lists the held approval with its identity, kind, summary and turn, and no hooks', async () => {
    const spawned = await withPendingApproval()

    const result = await spawned.harness.service.pendingAttention(USER, {})

    expect(result).toEqual({
      requests: [],
      linksRevision: spawned.harness.links.revision,
      links: [
        {
          executorNodeId: spawned.executorNodeId,
          approvals: [
            {
              requestId: 'req-1',
              kind: 'command',
              summary: 'rm -rf build',
              turnRef: 'turn-1',
            },
          ],
          hooks: [],
        },
      ],
    })
  })

  it('cuts the summary to 500 characters and keeps the turn reference nullable', async () => {
    const spawned = await withPendingApproval('x'.repeat(600))
    spawned.runtime.emit({
      type: 'approval.requested',
      requestId: 'req-2',
      kind: 'file',
      summary: 'write',
      turnRef: null,
    })
    await spawned.harness.service.whenIdle()

    const [link] = (await spawned.harness.service.pendingAttention(USER, {})).links

    expect(link.approvals[0].summary).toHaveLength(500)
    expect(link.approvals[1]).toEqual(
      expect.objectContaining({ requestId: 'req-2', summary: 'write', turnRef: null }),
    )

    const emoji = await withPendingApproval('😀'.repeat(400))
    const cut = await emoji.harness.service.pendingAttention(USER, {})
    expect(cut.links[0].approvals[0].summary.length).toBeLessThanOrEqual(500)
    expect(orchestrationAttentionResultSchema.safeParse(cut).success).toBe(true)
  })

  it('lists only the hooks still missing an approval for the exact pair key and hash', async () => {
    const spawned = await spawnedHarness()
    spawned.runtime.emit({ type: 'hooks.trust_pending', hooks: [H1, H2] })
    await spawned.harness.service.whenIdle()
    await spawned.harness.service.approveHooks(USER, {
      executorNodeId: spawned.executorNodeId,
      keys: ['k1'],
    })
    await spawned.harness.service.whenIdle()

    const [link] = (await spawned.harness.service.pendingAttention(USER, {})).links
    expect(link.hooks).toEqual([H2])

    spawned.harness.runtimes
      .get(spawned.executorNodeId)!
      .emit({ type: 'hooks.trust_pending', hooks: [{ ...H1, currentHash: 'hash-9' }, H2] })
    await spawned.harness.service.whenIdle()
    expect((await spawned.harness.service.pendingAttention(USER, {})).links[0].hooks).toEqual([
      { ...H1, currentHash: 'hash-9' },
      H2,
    ])
  })

  it('a single approved hook leaves both the read and the status count empty', async () => {
    const spawned = await spawnedHarness()
    spawned.runtime.emit({ type: 'hooks.trust_pending', hooks: [H1] })
    await spawned.harness.service.whenIdle()

    await spawned.harness.service.approveHooks(USER, {
      executorNodeId: spawned.executorNodeId,
      keys: ['k1'],
    })
    await spawned.harness.service.whenIdle()

    expect((await spawned.harness.service.pendingAttention(USER, {})).links[0].hooks).toEqual([])
    const status = await spawned.harness.service.status(USER, { to: spawned.executorNodeId })
    expect(status.links[0].pendingHooks).toBe(0)
  })

  it('the user sees every visible link; a target narrows the answer to that executor', async () => {
    const first = await withPendingApproval()
    const second = await first.harness.service.spawn(orchestratorPrincipal(), {
      requestId: '22222222-2222-4222-8222-222222222222',
      provider: 'codex',
    })
    await first.harness.service.whenIdle()

    const all = await first.harness.service.pendingAttention(USER, {})
    expect(all.links.map(link => link.executorNodeId).sort()).toEqual(
      [first.executorNodeId, second.executorNodeId].sort(),
    )

    const one = await first.harness.service.pendingAttention(USER, {
      executorNodeId: second.executorNodeId,
    })
    expect(one.links.map(link => link.executorNodeId)).toEqual([second.executorNodeId])
  })

  it('an agent without a target gets orch.not_linked and one with its own link sees only it', async () => {
    const spawned = await withPendingApproval()
    const orchestrator = orchestratorPrincipal()

    await expect(spawned.harness.service.pendingAttention(orchestrator, {})).rejects.toMatchObject({
      code: 'orch.not_linked',
    })

    const own = await spawned.harness.service.pendingAttention(orchestrator, {
      executorNodeId: spawned.executorNodeId,
    })
    expect(own.links.map(link => link.executorNodeId)).toEqual([spawned.executorNodeId])
  })

  it('refuses an executor of an active link and an unlinked target', async () => {
    const spawned = await withPendingApproval()

    await expect(
      spawned.harness.service.pendingAttention(orchestratorPrincipal(spawned.executorNodeId), {}),
    ).rejects.toMatchObject({ code: 'orch.forbidden' })
    await expect(
      spawned.harness.service.pendingAttention(USER, { executorNodeId: 'ghost' }),
    ).rejects.toMatchObject({ code: 'orch.not_linked' })
  })

  it('lists a pending conversation request with both titles, the reason and the window', async () => {
    const { harness, requestLinkId } = await withPendingRequest()

    const result = await harness.service.pendingAttention(USER, {})

    expect(result.requests).toEqual([
      {
        linkId: requestLinkId,
        orchestratorNodeId: ORCHESTRATOR,
        orchestratorTitle: 'orq',
        executorNodeId: 'exec-request',
        executorTitle: 'Builder',
        provider: 'codex',
        reason: 'Review the checkout flow',
        requestedAt: REQUEST_AT,
        expiresAt: new Date(
          Date.parse(REQUEST_AT) + ORCHESTRATION_LINK_REQUEST_TTL_MS,
        ).toISOString(),
      },
    ])
    expect(result.links).toEqual([])
    expect(orchestrationAttentionResultSchema.safeParse(result).success).toBe(true)
  })

  it('keeps the request visible to a targeted user read without an active link', async () => {
    const { harness } = await withPendingRequest()

    const result = await harness.service.pendingAttention(USER, {
      executorNodeId: 'exec-request',
    })

    expect(result.requests.map(request => request.executorNodeId)).toEqual(['exec-request'])
    expect(result.links).toEqual([])
  })

  it('omits an expired request from the read without writing the row', async () => {
    const { harness, requestLinkId } = await withPendingRequest()
    harness.clock.current = new Date(Date.parse(REQUEST_AT) + ORCHESTRATION_LINK_REQUEST_TTL_MS)

    const result = await harness.service.pendingAttention(USER, {})

    expect(result.requests).toEqual([])
    expect(result.links).toEqual([])
    expect(harness.links.rows.get(requestLinkId)?.state).toBe('requested')
  })

  it('gives an agent principal an empty request list even with a pending request', async () => {
    const spawned = await spawnedHarness()
    spawned.harness.nodes.set('exec-request', {
      nodeId: 'exec-request',
      provider: 'codex',
      title: 'Builder',
    })
    await spawned.harness.service.requestLink(orchestratorPrincipal(), {
      requestId: '44444444-4444-4444-8444-444444444444',
      to: 'exec-request',
      reason: 'Review the checkout flow',
    })
    await spawned.harness.service.whenIdle()

    const result = await spawned.harness.service.pendingAttention(orchestratorPrincipal(), {
      executorNodeId: spawned.executorNodeId,
    })

    expect(result.requests).toEqual([])
    expect(result.links.map(link => link.executorNodeId)).toEqual([spawned.executorNodeId])
  })

  it('falls back to the node id when a title is empty', async () => {
    const harness = await bootedHarness()
    harness.nodes.set('exec-request', {
      nodeId: 'exec-request',
      provider: 'codex',
      title: '',
    })
    await harness.service.requestLink(orchestratorPrincipal(), {
      requestId: '55555555-5555-4555-8555-555555555555',
      to: 'exec-request',
      reason: 'Review the checkout flow',
    })
    await harness.service.whenIdle()

    const [request] = (await harness.service.pendingAttention(USER, {})).requests
    expect(request.orchestratorTitle).toBe(ORCHESTRATOR)
    expect(request.executorTitle).toBe('exec-request')
  })

  it('empties the approvals after the request is answered', async () => {
    const spawned = await withPendingApproval()
    await spawned.harness.service.respondApproval(USER, {
      executorNodeId: spawned.executorNodeId,
      requestId: 'req-1',
      decision: 'accept',
    })

    expect((await spawned.harness.service.pendingAttention(USER, {})).links[0].approvals).toEqual(
      [],
    )
  })
})
