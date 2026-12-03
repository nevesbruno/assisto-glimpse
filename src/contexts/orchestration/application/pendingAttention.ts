import {
  isRequestExpired,
  ORCHESTRATION_LINK_REQUEST_TTL_MS,
  OrchestrationError,
  type AgentLink,
} from '../domain/agentLink'
import { visibleLinks, type OrchestrationPrincipal } from '../domain/orchestrationAuthorization'
import {
  ORCHESTRATION_ATTENTION_SUMMARY_MAX,
  type OrchestrationAttentionRequestDto,
  type OrchestrationAttentionResult,
  type OrchestrationPendingApprovalDto,
  type OrchestrationPendingHookDto,
} from '../../../shared/contracts/dto/orchestrationAttention'
import type { OrchestrationContext } from './OrchestrationService'

/**
 * A summary is a preview for a human, never the payload the executor holds. The cut counts UTF-16
 * units, as the DTO bound does, and never splits a surrogate pair.
 */
function cutSummary(summary: string): string {
  let cut = ''
  for (const char of summary) {
    if (cut.length + char.length > ORCHESTRATION_ATTENTION_SUMMARY_MAX) {
      break
    }
    cut += char
  }
  return cut
}

function pairId(key: string, currentHash: string): string {
  return `${key}\u0000${currentHash}`
}

async function pendingHooksOf(
  ctx: OrchestrationContext,
  executorNodeId: string,
): Promise<OrchestrationPendingHookDto[]> {
  const pending = ctx.slotOf(executorNodeId).pendingHooks
  const approved = await ctx.deps.hookApprovals.findApproved(
    pending.map(({ key, currentHash }) => ({ key, currentHash })),
  )
  const approvedPairs = new Set(approved.map(hook => pairId(hook.key, hook.currentHash)))
  return pending.filter(hook => !approvedPairs.has(pairId(hook.key, hook.currentHash)))
}

async function attentionLinkOf(ctx: OrchestrationContext, executorNodeId: string) {
  const approvals: OrchestrationPendingApprovalDto[] = [
    ...ctx.slotOf(executorNodeId).pendingApprovals.values(),
  ].map(approval => ({
    requestId: approval.requestId,
    kind: approval.kind,
    summary: cutSummary(approval.summary),
    turnRef: approval.turnRef,
  }))
  return {
    executorNodeId,
    approvals,
    hooks: await pendingHooksOf(ctx, executorNodeId),
  }
}

/**
 * A pending conversation request becomes one card. The window is derived from the request
 * timestamp at read time, so an explicit expiry column never exists; an expired row is dropped
 * here and closed by the boot or link list sweep.
 */
async function attentionRequestOf(
  ctx: OrchestrationContext,
  link: AgentLink,
): Promise<OrchestrationAttentionRequestDto | null> {
  if (link.requestedAt === null || !link.requestReason) {
    return null
  }
  const requestedAt = Date.parse(link.requestedAt)
  if (Number.isNaN(requestedAt)) {
    return null
  }
  const [orchestrator, executor] = await Promise.all([
    ctx.deps.nodes.findNode(link.orchestratorNodeId),
    ctx.deps.nodes.findNode(link.executorNodeId),
  ])
  if (!orchestrator || !executor) {
    return null
  }
  return {
    linkId: link.id,
    orchestratorNodeId: link.orchestratorNodeId,
    orchestratorTitle: orchestrator.title || orchestrator.nodeId,
    executorNodeId: link.executorNodeId,
    executorTitle: executor.title || executor.nodeId,
    provider: link.provider,
    reason: link.requestReason,
    requestedAt: link.requestedAt,
    expiresAt: new Date(requestedAt + ORCHESTRATION_LINK_REQUEST_TTL_MS).toISOString(),
  }
}

/** Only the user answers a conversation request; an agent never sees another pair's request. */
async function attentionRequestsOf(
  ctx: OrchestrationContext,
  principal: OrchestrationPrincipal,
  executorNodeId: string | null,
): Promise<OrchestrationAttentionRequestDto[]> {
  if (principal.kind !== 'user') {
    return []
  }
  const now = ctx.deps.clock.now()
  const requested = (await ctx.deps.links.listRequested())
    .filter(link => !isRequestExpired(link, now))
    .filter(link => executorNodeId === null || link.executorNodeId === executorNodeId)
  const cards = await Promise.all(requested.map(link => attentionRequestOf(ctx, link)))
  return cards.filter((card): card is OrchestrationAttentionRequestDto => card !== null)
}

/**
 * Reads the attention the user can answer from the window: approvals held by a slot, hooks
 * still waiting for trust and conversation requests waiting for a click. Authorization stays
 * here, as in every other orchestration use case; the caller only decides which links to show.
 */
export async function pendingAttention(
  ctx: OrchestrationContext,
  principal: OrchestrationPrincipal,
  executorNodeId: string | null,
): Promise<OrchestrationAttentionResult> {
  await ctx.authorize(principal, 'orch.approval.list', executorNodeId)
  const [activeLinks, requests] = await Promise.all([
    ctx.deps.links.listActive(),
    attentionRequestsOf(ctx, principal, executorNodeId),
  ])
  const visible = visibleLinks(principal, activeLinks)
  const selected =
    executorNodeId === null
      ? visible
      : visible.filter(link => link.executorNodeId === executorNodeId)
  // A request is attention for the target even before an active link exists; the user opens
  // the same window to answer it.
  if (executorNodeId !== null && selected.length === 0 && requests.length === 0) {
    throw new OrchestrationError('orch.not_linked')
  }
  return {
    requests,
    linksRevision: await ctx.deps.links.readLinksRevision(),
    links: await Promise.all(selected.map(link => attentionLinkOf(ctx, link.executorNodeId))),
  }
}
