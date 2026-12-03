import { describe, expect, it } from 'vitest'
import { orchAttentionOperations } from '../../../src/shared/contracts/controlSurface/operations/domains/orchAttention'
import { orchOperations } from '../../../src/shared/contracts/controlSurface/operations/domains/orch'
import {
  APP_ERROR_CODES,
  ORCHESTRATION_ERROR_CODES,
  orchestrationAttentionRequestSchema,
  orchestrationAttentionResultSchema,
  orchestrationPendingApprovalSchema,
  orchestrationPendingHookSchema,
} from '../../../src/shared/contracts/dto'

const [list] = orchAttentionOperations
const byId = Object.fromEntries(orchAttentionOperations.map(op => [op.id, op]))

const approval = {
  requestId: 'req-1',
  kind: 'command',
  summary: 'rm -rf build',
  turnRef: 'turn-1',
}
const hook = {
  key: 'k1',
  event: 'PreToolUse',
  origin: '/home/u/hook.sh',
  currentHash: 'hash-1',
}
const request = {
  linkId: '11111111-1111-4111-8111-111111111111',
  orchestratorNodeId: 'orq',
  orchestratorTitle: 'Orchestrator',
  executorNodeId: 'exec-1',
  executorTitle: 'Builder',
  provider: 'codex',
  reason: 'Review the checkout flow',
  requestedAt: '2026-11-09T12:00:00.000Z',
  expiresAt: '2026-11-09T12:30:00.000Z',
}

describe('orch.approval.list contract', () => {
  it('is one query, interact scope, always available', () => {
    expect(orchAttentionOperations.map(op => op.id)).toEqual(['orch.approval.list'])
    expect(list).toMatchObject({
      kind: 'query',
      scope: 'interact',
      availability: 'always',
      contract: 'schema',
    })
    expect(list.summary).toContain('approval')
  })

  it('stays outside the twelve orch operations and only declares registered errors', () => {
    expect(orchOperations).toHaveLength(14)
    expect(orchOperations.map(op => op.id)).not.toContain('orch.approval.list')
    for (const code of ORCHESTRATION_ERROR_CODES) {
      expect(APP_ERROR_CODES).toContain(code)
    }
    for (const code of list.errors) {
      expect(['orch.forbidden', 'orch.not_linked']).toContain(code)
    }
  })

  it('accepts an optional executor target and refuses anything else', () => {
    expect(byId['orch.approval.list'].input.safeParse({}).success).toBe(true)
    expect(byId['orch.approval.list'].input.safeParse({ executorNodeId: 'exec-1' }).success).toBe(
      true,
    )
    expect(byId['orch.approval.list'].input.safeParse({ to: 'exec-1' }).success).toBe(false)
    expect(byId['orch.approval.list'].input.safeParse({ executorNodeId: '  ' }).success).toBe(false)
  })

  it('bounds the approval summary at 500 characters and keeps turnRef nullable', () => {
    expect(orchestrationPendingApprovalSchema.safeParse(approval).success).toBe(true)
    expect(
      orchestrationPendingApprovalSchema.safeParse({ ...approval, summary: 'x'.repeat(500) })
        .success,
    ).toBe(true)
    expect(
      orchestrationPendingApprovalSchema.safeParse({ ...approval, summary: 'x'.repeat(501) })
        .success,
    ).toBe(false)
    expect(
      orchestrationPendingApprovalSchema.safeParse({ ...approval, turnRef: null }).success,
    ).toBe(true)
    expect(orchestrationPendingApprovalSchema.safeParse({ ...approval, extra: true }).success).toBe(
      false,
    )
  })

  it('carries the exact hook pair key and hash', () => {
    expect(orchestrationPendingHookSchema.safeParse(hook).success).toBe(true)
    for (const field of ['key', 'currentHash']) {
      expect(orchestrationPendingHookSchema.safeParse({ ...hook, [field]: '' }).success).toBe(false)
    }
    expect(orchestrationPendingHookSchema.safeParse({ ...hook, hash: 'x' }).success).toBe(false)
  })

  it('fixes the result shape as a strict object with requests first and strict links', () => {
    const result = {
      requests: [request],
      linksRevision: 3,
      links: [{ executorNodeId: 'exec-1', approvals: [approval], hooks: [hook] }],
    }
    expect(orchestrationAttentionResultSchema.safeParse(result).success).toBe(true)
    expect(Object.keys(orchestrationAttentionResultSchema.parse(result))).toEqual([
      'requests',
      'linksRevision',
      'links',
    ])
    expect(
      orchestrationAttentionResultSchema.safeParse({
        ...result,
        links: [{ ...result.links[0], attention: 1 }],
      }).success,
    ).toBe(false)
    expect(
      orchestrationAttentionResultSchema.safeParse({ ...result, linksRevision: -1 }).success,
    ).toBe(false)
    expect(orchestrationAttentionResultSchema.safeParse({ ...result, extra: true }).success).toBe(
      false,
    )
  })

  it('requires requests even when there is no pending request', () => {
    const result = {
      linksRevision: 3,
      links: [{ executorNodeId: 'exec-1', approvals: [approval], hooks: [hook] }],
    }
    expect(orchestrationAttentionResultSchema.safeParse(result).success).toBe(false)
    expect(orchestrationAttentionResultSchema.safeParse({ ...result, requests: [] }).success).toBe(
      true,
    )
  })

  it('fixes the request card identity, both titles, the reason and the window', () => {
    expect(orchestrationAttentionRequestSchema.safeParse(request).success).toBe(true)
    for (const field of [
      'orchestratorNodeId',
      'orchestratorTitle',
      'executorNodeId',
      'executorTitle',
      'provider',
      'reason',
      'requestedAt',
      'expiresAt',
    ]) {
      expect(
        orchestrationAttentionRequestSchema.safeParse({ ...request, [field]: '' }).success,
      ).toBe(false)
    }
    expect(
      orchestrationAttentionRequestSchema.safeParse({
        ...request,
        linkId: 'not-a-uuid',
      }).success,
    ).toBe(false)
    expect(orchestrationAttentionRequestSchema.safeParse({ ...request, extra: true }).success).toBe(
      false,
    )
  })
})
