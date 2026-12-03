import { createAppError } from '../../../shared/errors/appError'
import {
  assertExecutorFree,
  assertLinkEndpoints,
  closeLink,
  isRequestExpired,
  OrchestrationError,
  type AgentLink,
  type AgentLinkState,
  type LinkNodeRef,
} from '../domain/agentLink'
import type { OrchestrationPrincipal } from '../domain/orchestrationAuthorization'
import { activateLinkedExecutor } from './linkBootstrap'
import { closeExecutorLink } from './linkLifecycle'
import type { OrchestrationContext } from './OrchestrationService'
import { translateRuntimeError } from './runtimeErrors'

const CAS_ATTEMPTS = 5

export interface RespondLinkRequestInput {
  readonly linkId: string
  readonly decision: 'accept' | 'decline'
}

export interface RespondLinkRequestResult {
  readonly linkId: string
  readonly state: AgentLinkState
}

function nodeRef(node: LinkNodeRef): LinkNodeRef {
  return { nodeId: node.nodeId, projectId: node.projectId, provider: node.provider }
}

function stateRefusal(link: AgentLink): never {
  if (link.state === 'closed' && link.closeReason === 'expired') {
    throw createAppError('orch.link_invalid', { details: { reason: 'expired' } })
  }
  throw createAppError('orch.link_invalid', { details: { state: link.state } })
}

async function publish(ctx: OrchestrationContext, projectId: string): Promise<void> {
  const { links, events } = ctx.deps
  events.publishLinksUpdated({
    linksRevision: await links.readLinksRevision(),
    projectIds: [projectId],
  })
}

/** Returns null when the row moved under the compare and swap, so the caller reads it again. */
async function tryAccept(
  ctx: OrchestrationContext,
  current: AgentLink,
  now: Date,
): Promise<RespondLinkRequestResult | null> {
  const [orchestrator, executor] = await Promise.all([
    ctx.deps.nodes.findNode(current.orchestratorNodeId),
    ctx.deps.nodes.findNode(current.executorNodeId),
  ])
  if (!orchestrator || !executor) {
    throw new OrchestrationError('orch.link_invalid', 'node not found')
  }
  const active = await ctx.deps.links.listActive()
  assertLinkEndpoints(nodeRef(orchestrator), nodeRef(executor), active)
  assertExecutorFree(executor.nodeId, active)
  const next: AgentLink = {
    ...current,
    state: 'active',
    executorSessionRef: executor.sessionRef ?? current.executorSessionRef,
    revision: current.revision + 1,
    updatedAt: now.toISOString(),
  }
  const result = await ctx.deps.links.update(next)
  if (!result.ok) {
    return null
  }
  await publish(ctx, next.projectId)
  try {
    await activateLinkedExecutor(ctx, next)
  } catch (error) {
    await closeExecutorLink(ctx, next, 'spawn_failed', true)
    throw translateRuntimeError(error)
  }
  return { linkId: next.id, state: next.state }
}

/** The user accepts or declines the request; the accept revalidates L1 and L2 before activating. */
export async function respondLinkRequest(
  ctx: OrchestrationContext,
  principal: OrchestrationPrincipal,
  input: RespondLinkRequestInput,
): Promise<RespondLinkRequestResult> {
  await ctx.authorize(principal, 'orch.link.respond', null)
  const known = await ctx.deps.links.findById(input.linkId)
  if (!known) {
    throw new OrchestrationError('orch.not_linked')
  }
  return ctx.runExclusive(known.executorNodeId, async () => {
    const { links, clock } = ctx.deps
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const current = await links.findById(input.linkId)
      if (!current) {
        throw new OrchestrationError('orch.not_linked')
      }
      if (current.state !== 'requested') {
        stateRefusal(current)
      }
      const now = clock.now()
      if (isRequestExpired(current, now)) {
        const closed = closeLink(current, 'expired', now)
        const expired = await links.update(closed)
        if (!expired.ok) {
          continue
        }
        await publish(ctx, closed.projectId)
        throw createAppError('orch.link_invalid', { details: { reason: 'expired' } })
      }
      if (input.decision === 'decline') {
        const closed = closeLink(current, 'declined', now)
        const result = await links.update(closed)
        if (!result.ok) {
          continue
        }
        await publish(ctx, closed.projectId)
        return { linkId: closed.id, state: closed.state }
      }
      const accepted = await tryAccept(ctx, current, now)
      if (accepted) {
        return accepted
      }
    }
    throw new Error('link request kept changing, gave up after ' + CAS_ATTEMPTS + ' attempts')
  })
}
