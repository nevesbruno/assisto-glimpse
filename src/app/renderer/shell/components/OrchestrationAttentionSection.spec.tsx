import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyUiLanguage } from '@app/renderer/i18n'
import type { OrchestrationAttentionResult } from '@shared/contracts/dto/orchestrationAttention'
import { orchestrationAttention } from '@contexts/orchestration/presentation/renderer/orchestrationAttentionStore'
import { OrchestrationAttentionSection } from './OrchestrationAttentionSection'

const request = {
  linkId: '22222222-2222-4222-8222-222222222222',
  orchestratorNodeId: 'orch',
  orchestratorTitle: 'Orchestrator',
  executorNodeId: 'exec-1',
  executorTitle: 'Builder',
  provider: 'codex',
  reason: 'Review the checkout flow',
  requestedAt: '2026-11-09T12:00:00.000Z',
  expiresAt: '2026-11-09T12:30:00.000Z',
}

const result = (
  overrides: Partial<OrchestrationAttentionResult> = {},
): OrchestrationAttentionResult => ({
  requests: [],
  linksRevision: 1,
  links: [],
  ...overrides,
})

describe('OrchestrationAttentionSection', () => {
  const invoke = vi.fn()

  beforeEach(async () => {
    await applyUiLanguage('en')
    orchestrationAttention.reset()
    invoke.mockReset()
    vi.stubGlobal('opencoveApi', { controlSurface: { invoke } })
  })

  afterEach(() => {
    cleanup()
    orchestrationAttention.reset()
    vi.unstubAllGlobals()
  })

  it('lists a pending request without an active link and opens its target', async () => {
    invoke.mockResolvedValue(result({ requests: [request] }))
    const onOpen = vi.fn()

    render(<OrchestrationAttentionSection onOpen={onOpen} />)
    await act(async () => {})

    expect(screen.getByTestId('control-center-approvals')).toBeInTheDocument()
    expect(screen.getByText('Builder')).toBeInTheDocument()
    expect(
      screen.getByTestId(`control-center-approvals-request-count-${request.linkId}`),
    ).toHaveTextContent('1 request')

    fireEvent.click(screen.getByTestId(`control-center-approvals-open-request-${request.linkId}`))

    expect(onOpen).toHaveBeenCalledWith(request.executorNodeId)
  })

  it('renders nothing when neither a request nor a link item waits', async () => {
    invoke.mockResolvedValue(result())

    render(<OrchestrationAttentionSection onOpen={vi.fn()} />)
    await act(async () => {})

    expect(screen.queryByTestId('control-center-approvals')).toBeNull()
  })
})
