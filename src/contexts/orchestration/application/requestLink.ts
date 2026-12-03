import { createAppError } from '../../../shared/errors/appError'
import {
  closeLink,
  createRequestedLink,
  isRequestExpired,
  OrchestrationError,
  type AgentLink,
  type AgentLinkState,
} from '../domain/agentLink'
import type { OrchestrationPrincipal } from '../domain/orchestrationAuthorization'
import type { OrchestrationContext } from './OrchestrationService'

export interface RequestLinkInput {
  readonly requestId: string
  /** Executor node id first, then an exact title inside the orchestrator project. */
  readonly to: string
  readonly reason: string
  readonly kind?: 'executor' | 'peer'
}

export interface RequestLinkResult {
  readonly linkId: string
  readonly state: AgentLinkState
  readonly duplicate: boolean
}

export interface LinkCandidate {
  readonly id: string
  readonly title: string
  readonly provider: string
}

function targetNotFound(candidates: readonly LinkCandidate[]): never {
  throw createAppError('common.invalid_input', {
    debugMessage:
      candidates.length === 0
        ? 'No node matches the request target in the orchestrator project.'
        : 'More than one node matches the request target; use the node id.',
    details: { candidates },
  })
}

async function resolveTarget(
  ctx: OrchestrationContext,
  projectId: string,
  to: string,
): Promise<{
  nodeId: string
  title: string
  provider: string
  projectId: string
  spaceId: string
  sessionRef: string | null
}> {
  const byId = await ctx.deps.nodes.findNode(to)
  if (byId) {
    return byId
  }
  const matches = await ctx.deps.nodes.listNodesByTitle(projectId, to)
  if (matches.length === 1) {
    return matches[0]
  }
  targetNotFound(
    matches
      .map(node => ({ id: node.nodeId, title: node.title, provider: node.provider }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  )
}

function samePair(link: AgentLink, orchestratorNodeId: string, executorNodeId: string): boolean {
  return link.orchestratorNodeId === orchestratorNodeId && link.executorNodeId === executorNodeId
}

async function existingPair(
  ctx: OrchestrationContext,
  orchestratorNodeId: string,
  executorNodeId: string,
): Promise<AgentLink | null> {
  const { links } = ctx.deps
  const requested = (await links.listRequested()).find(link =>
    samePair(link, orchestratorNodeId, executorNodeId),
  )
  if (requested) {
    return requested
  }
  const active = await links.findActiveByExecutor(executorNodeId)
  return active && samePair(active, orchestratorNodeId, executorNodeId) ? active : null
}

/** The orchestrator asks for a link; only the user response turns it into an active service. */
export async function requestLink(
  ctx: OrchestrationContext,
  principal: OrchestrationPrincipal,
  input: RequestLinkInput,
): Promise<RequestLinkResult> {
  if (principal.kind !== 'agent') {
    throw new OrchestrationError(
      'orch.forbidden',
      'a conversation request needs an orchestrating agent',
    )
  }
  await ctx.authorize(principal, 'orch.link.request', null)
  if ((input.kind ?? 'executor') !== 'executor') {
    throw createAppError('common.invalid_input', {
      debugMessage: 'peer requests arrive with F3-05',
    })
  }
  const { nodes, links, ids, clock, events } = ctx.deps
  const orchestrator = await nodes.findNode(principal.nodeId)
  if (!orchestrator) {
    throw new OrchestrationError('orch.link_invalid', 'orchestrator not found')
  }
  const executor = await resolveTarget(ctx, orchestrator.projectId, input.to)
  return ctx.runExclusive(executor.nodeId, async () => {
    const existing = await existingPair(ctx, orchestrator.nodeId, executor.nodeId)
    if (existing) {
      return { linkId: existing.id, state: existing.state, duplicate: true }
    }
    const link = createRequestedLink({
      id: ids.uuid(),
      spaceId: executor.spaceId,
      orchestrator: {
        nodeId: orchestrator.nodeId,
        projectId: orchestrator.projectId,
        provider: orchestrator.provider,
      },
      executor: {
        nodeId: executor.nodeId,
        projectId: executor.projectId,
        provider: executor.provider,
      },
      executorSessionRef: executor.sessionRef,
      requestReason: input.reason,
      existingLinks: await links.listActive(),
      now: clock.now(),
    })
    const inserted = await links.insert(link)
    if (!inserted.ok) {
      if (inserted.reason === 'executor_already_linked') {
        const raced = await links.findActiveByExecutor(executor.nodeId)
        if (raced && samePair(raced, orchestrator.nodeId, executor.nodeId)) {
          return { linkId: raced.id, state: raced.state, duplicate: true }
        }
      }
      throw new OrchestrationError('orch.link_invalid', inserted.reason)
    }
    events.publishLinksUpdated({
      linksRevision: await links.readLinksRevision(),
      projectIds: [link.projectId],
    })
    return { linkId: link.id, state: link.state, duplicate: false }
  })
}

/**
 * Closes the requests past the TTL by compare and swap. Runs in finishBoot and before every
 * read of the link list, so an old request never waits for a click that came too late.
 */
export async function expireRequestedLinks(ctx: OrchestrationContext): Promise<void> {
  const { links, clock, events } = ctx.deps
  const now = clock.now()
  const candidates = (await links.listRequested()).filter(link => isRequestExpired(link, now))
  const closedProjects = new Set<string>()
  for (const candidate of candidates) {
    const current = await links.findById(candidate.id)
    if (!current || !isRequestExpired(current, now)) {
      continue
    }
    const result = await links.update(closeLink(current, 'expired', now))
    if (result.ok) {
      closedProjects.add(result.value.projectId)
    }
  }
  if (closedProjects.size > 0) {
    events.publishLinksUpdated({
      linksRevision: await links.readLinksRevision(),
      projectIds: [...closedProjects],
    })
  }
}
