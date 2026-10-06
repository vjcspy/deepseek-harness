/**
 * The grouping seam: the pure derivation, the registry service, and the
 * sidebar consumption through the derived tree.
 */
// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ISessions, SessionListState, SessionProjectionSnapshot, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { EnvironmentId, IWorkspaces, WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  deriveGroupingData, deriveGroupingView, groupKeyOf, groupingParents, isProviderGroupKey,
  isProviderKeyOf, isProviderNamespacedKey, providerKey, providerKeyAncestors, resolveSessionPath,
  type GroupingInput, type GroupingProvider, type GroupingRowDrop, type GroupingRowIdentity, type GroupingSource,
} from '../src/client/grouping.ts'
import { GroupingService } from '../src/client/grouping-service.ts'
import {
  deriveGroups, ownsGroup, UNGROUPED_KEY, type SessionRowState, type TreeView,
} from '../src/client/tree.ts'
import { pinOrderAccounts, pinOrderSource } from '../src/client/pin-order.ts'
import { FLAT_SESSION_ORDER_KEY as FLAT_ORDER } from '../src/client/stores.ts'

const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId
const summary = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sid(id), displayTitle: id, running: false, blank: false, updatedAt: 0, ...overrides,
  retainedBy: overrides.retainedBy ?? {},
})
const list = (...items: readonly SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  phase: 'ready',
  projectionsBySession: {},
})
const workspace = (id: string, sessionIds: readonly string[]): WorkspaceView => ({
  workspaceId: wid(id), defaultEnvironmentId: `env-${id}` as EnvironmentId, path: `/w/${id}`, title: id,
  sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})
const noRows: SessionRowState = { pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' }
const noStatuses = new Map()
/** One loaded subagent catalog row: the running child a parent's count is read from. */
const catalog = (childId: SessionId): SessionProjectionSnapshot => ({
  values: {
    subagentCatalog: [{ id: childId, mode: 'continuable', label: childId, createdAt: 1 }],
  },
  state: 'ready',
  error: null,
})

/**
 * A provider under the id `p`, claiming the Sessions whose id starts with
 * `prefix` as the single row `p:<prefix>`. Every other Session stays on the
 * core Workspace grouping.
 */
function prefixProvider(prefix: string, order?: number): GroupingProvider {
  return {
    id: 'p',
    resolve: session => session.id.startsWith(prefix)
      ? [{ key: prefix, label: `row-${prefix}`, ...(order === undefined ? {} : { order }) }]
      : undefined,
  }
}

/** A second single-level provider, so two providers can be compared. */
function otherProvider(prefix: string): GroupingProvider {
  return {
    id: 'q',
    resolve: session => session.id.startsWith(prefix)
      ? [{ key: prefix, label: `other-${prefix}` }]
      : undefined,
  }
}

/** A provider under the id `p` claiming the `a…` Sessions with a two-level path. */
function nestedProvider(): GroupingProvider {
  return {
    id: 'p',
    resolve: session => session.id.startsWith('a')
      ? [{ key: 'top', label: 'Top', order: 5 }, { key: 'leaf', label: 'Leaf', order: 1 }]
      : undefined,
  }
}

function sourceOf(providers: readonly GroupingProvider[], sessions: readonly SessionSummary[]): GroupingSource {
  const input: GroupingInput = { providers, list: list(...sessions), workspaces: [], expandedGroups: [] }
  return deriveGroupingView(deriveGroupingData(input), { ...input, orderBy: 'updated', savedOrder: {} })
}

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

describe('group keys', () => {
  it('namespaces every level by the provider id so a Workspace id can never be reused', () => {
    const providers = [{ id: 'ws', resolve: () => undefined }]
    expect(providerKey('ws', undefined, 'k')).toBe('ws:k')
    expect(providerKey('ws', 'ws:k', 'sub')).toBe('ws:k:sub')
    expect(isProviderGroupKey('ws:k', providers)).toBe(true)
    expect(isProviderGroupKey('ws:k:sub', providers)).toBe(true)
    expect(isProviderKeyOf('ws', 'ws:k:sub')).toBe(true)
    // A Workspace id that happens to equal a provider id is still a Workspace key.
    expect(isProviderGroupKey('ws', providers)).toBe(false)
    expect(isProviderGroupKey('', providers)).toBe(false)
    expect(isProviderKeyOf('ws', 'wsx:k')).toBe(false)
  })

  it('walks a nested row key up to its provider root', () => {
    const source = sourceOf([nestedProvider()], [summary('a1')])
    expect(providerKeyAncestors(source.grouping.rows, 'p:top:leaf')).toEqual(['p:top', 'p:top:leaf'])
    expect(providerKeyAncestors(source.grouping.rows, 'p:top')).toEqual(['p:top'])
    expect(providerKeyAncestors(source.grouping.rows, 'missing')).toEqual([])
  })

  it('reports the parent of each nested row', () => {
    const source = sourceOf([nestedProvider()], [summary('a1')])
    expect([...groupingParents(source.grouping.rows)]).toEqual([['p:top:leaf', 'p:top']])
  })

  it('recognizes a provider-namespaced key by shape, without a registered provider', () => {
    expect(isProviderNamespacedKey('p:top')).toBe(true)
    expect(isProviderNamespacedKey('p:top:leaf')).toBe(true)
    // Every key the browser owns itself is colon-free.
    expect(isProviderNamespacedKey('')).toBe(false)
    expect(isProviderNamespacedKey(FLAT_ORDER)).toBe(false)
    expect(isProviderNamespacedKey('4f1c2b90-3d7a-4d2c-8f0e-6a5b4c3d2e1f')).toBe(false)
    expect(isProviderNamespacedKey('nested')).toBe(false)
  })
})

describe('resolveSessionPath', () => {
  it('returns undefined when no provider claims the Session', () => {
    expect(resolveSessionPath([prefixProvider('a')], summary('z9'))).toBeUndefined()
    expect(resolveSessionPath([], summary('a1'))).toBeUndefined()
  })

  it('takes the first claiming provider and ignores the rest', () => {
    expect(resolveSessionPath([nestedProvider(), prefixProvider('a')], summary('a1')))
      .toEqual([{ key: 'top', label: 'Top', order: 5 }, { key: 'leaf', label: 'Leaf', order: 1 }])
  })

  it('drops an empty path and the elements whose key cannot be namespaced', () => {
    const provider: GroupingProvider = {
      id: 'p',
      resolve: session => session.id === 'a1'
        ? []
        : session.id === 'a2'
          ? [{ key: 'x:y', label: 'colon' }, { key: '', label: 'empty' }, { key: 'ok', label: 'kept' }]
          : [{ key: 'all:dropped', label: 'colon' }],
    }
    expect(resolveSessionPath([provider], summary('a1'))).toBeUndefined()
    expect(resolveSessionPath([provider], summary('a2'))).toEqual([{ key: 'ok', label: 'kept' }])
    expect(resolveSessionPath([provider], summary('a3'))).toBeUndefined()
  })

  it('propagates a provider throw, which the seam never silently swallows', () => {
    const faulty: GroupingProvider = { id: 'faulty', resolve: () => { throw new Error('provider exploded') } }
    expect(() => resolveSessionPath([faulty], summary('a1'))).toThrow('provider exploded')
    expect(() => sourceOf([faulty, prefixProvider('a')], [summary('a1')])).toThrow('provider exploded')
  })
})

describe('deriveGroupingData', () => {
  it('derives nothing from an empty registry and leaves every account to the core grouping', () => {
    const data = deriveGroupingData({
      providers: [], list: list(summary('a1'), summary('b1')), workspaces: [workspace('a', ['a1'])],
      expandedGroups: [],
    })
    expect(data.nodes).toEqual([])
    expect(data.assignments).toEqual([])
    expect(data.ungrouped.map(item => item.id)).toEqual([sid('a1'), sid('b1')])
    expect(data.workspaceMembers.get(wid('a'))?.map(item => item.id)).toEqual([sid('a1')])
  })

  it('assigns each claimed Session to one row and keeps every row on a claimed path', () => {
    const hidden = summary('a2', { blank: true })
    const data = deriveGroupingData({
      providers: [prefixProvider('a')], list: list(summary('a1'), hidden, summary('z9')), workspaces: [], expandedGroups: [],
    })
    expect(data.assignments.map(assignment => [assignment.sessionId, assignment.key]))
      .toEqual([[sid('a1'), 'p:a'], [sid('a2'), 'p:a']])
    expect([...data.visibleKeys]).toEqual(['p:a'])
    expect(data.members.get('p:a')?.map(item => item.id)).toEqual([sid('a1'), sid('a2')])
    expect(data.ungrouped.map(item => item.id)).toEqual([sid('z9')])
  })

  it('removes a claimed Session from its Workspace account and parks the unclaimed one', () => {
    const data = deriveGroupingData({
      providers: [prefixProvider('a')], list: list(summary('a1'), summary('b1')),
      workspaces: [workspace('w', ['a1', 'b1'])], expandedGroups: [],
    })
    expect(data.workspaceMembers.get(wid('w'))?.map(item => item.id)).toEqual([sid('b1')])
    expect(data.ungrouped.map(item => item.id)).toEqual([sid('b1')])
  })

  it('keeps an unclaimed Session in the Workspace account with no provider row', () => {
    const data = deriveGroupingData({
      providers: [nestedProvider()], list: list(summary('a1'), summary('b1')),
      workspaces: [workspace('w', ['a1', 'b1'])], expandedGroups: [],
    })
    expect(data.workspaceMembers.get(wid('w'))?.map(item => item.id)).toEqual([sid('b1')])
    expect(data.nodes.map(node => node.key)).toEqual(['p:top', 'p:top:leaf'])
    expect(data.nodes.map(node => node.parentKey)).toEqual([undefined, 'p:top'])
    expect(data.nodes.map(node => [node.label, node.order, node.providerId, node.localKey]))
      .toEqual([['Top', 5, 'p', 'top'], ['Leaf', 1, 'p', 'leaf']])
  })

  it('orders sibling rows by the declared order, then by key', () => {
    const ordered: GroupingProvider = {
      id: 'p',
      resolve: session => [{ key: session.id, label: session.id, order: session.id === 'late' ? 9 : 1 }],
    }
    expect(sourceOf([ordered], [summary('late'), summary('early')]).grouping.rows.map(row => row.key))
      .toEqual(['p:early', 'p:late'])
    // Two elements with no order tie on key, so the page does not follow list order.
    const unordered: GroupingProvider = { id: 'p', resolve: session => [{ key: session.id, label: session.id }] }
    expect(sourceOf([unordered], [summary('b'), summary('a')]).grouping.rows.map(row => row.key))
      .toEqual(['p:a', 'p:b'])
    // Four equal-order rows claimed in an order that is neither ascending nor
    // descending: the key tie-break still decides, in both directions.
    expect(sourceOf([unordered], [summary('b'), summary('d'), summary('a'), summary('c')])
      .grouping.rows.map(row => row.key))
      .toEqual(['p:a', 'p:b', 'p:c', 'p:d'])
  })

  it('keeps the first label an element was seen with and fills an empty one', () => {
    const provider: GroupingProvider = {
      id: 'p',
      resolve: session => [{ key: 'k', label: session.id === 'a1' ? 'First' : 'other' }],
    }
    const data = deriveGroupingData({
      providers: [provider], list: list(summary('a1'), summary('b1')), workspaces: [], expandedGroups: [],
    })
    expect(data.nodes).toHaveLength(1)
    expect(data.nodes[0]).toMatchObject({ key: 'p:k', label: 'First' })
    // The same key, but the element that claimed it first declared no label:
    // the row keeps the empty label while it is the only claimant, and takes
    // the next claimant's label once one arrives.
    const unlabelled: GroupingProvider = {
      id: 'p',
      resolve: session => [{ key: 'k', label: session.id === 'a1' ? '' : 'Filled' }],
    }
    expect(deriveGroupingData({
      providers: [unlabelled], list: list(summary('a1')), workspaces: [], expandedGroups: [],
    }).nodes[0]?.label).toBe('')
    const filled = deriveGroupingData({
      providers: [unlabelled], list: list(summary('a1'), summary('b1')), workspaces: [], expandedGroups: [],
    })
    expect(filled.nodes).toHaveLength(1)
    expect(filled.nodes[0]).toMatchObject({ key: 'p:k', label: 'Filled' })
  })
})

describe('deriveGroupingView', () => {
  it('publishes each row account plus the ungrouped bucket, ordered by the selected mode', () => {
    const sessions = [summary('a1', { updatedAt: 1 }), summary('a2', { updatedAt: 5 }), summary('z1', { updatedAt: 3 })]
    const source = sourceOf([prefixProvider('a')], sessions)
    expect(source.orders['p:a']).toEqual([sid('a2'), sid('a1')])
    expect(source.orders['']).toEqual([sid('z1')])
    expect(source.labelsBySession.get(sid('a1'))).toBe('row-a')
    // An unclaimed Session carries no provider label, so a result keeps its Workspace title.
    expect(source.labelsBySession.has(sid('z1'))).toBe(false)
  })

  it('reads a saved manual order for a provider row and for the ungrouped bucket', () => {
    const sessions = [summary('a1', { updatedAt: 9 }), summary('a2', { updatedAt: 1 }), summary('z1', { updatedAt: 4 })]
    const input: GroupingInput = { providers: [prefixProvider('a')], list: list(...sessions), workspaces: [], expandedGroups: [] }
    const source = deriveGroupingView(deriveGroupingData(input), {
      ...input, orderBy: 'manual', savedOrder: { 'p:a': ['a2'], '': ['z1'] },
    })
    expect(source.orders['p:a']).toEqual([sid('a2'), sid('a1')])
    expect(source.orders['']).toEqual([sid('z1')])
  })

  it('takes the expanded rows and the membership from the viewing state', () => {
    const sessions = [summary('a1'), summary('b1')]
    const input: GroupingInput = {
      providers: [prefixProvider('a')], list: list(...sessions), workspaces: [], expandedGroups: ['p:a'],
    }
    const source = deriveGroupingView(deriveGroupingData(input), { ...input, orderBy: 'updated', savedOrder: {} })
    expect(source.grouping.expanded).toEqual(['p:a'])
    // b1 is unclaimed, so it has no provider row and no membership.
    expect(source.grouping.membersByKey.has('p:b')).toBe(false)
    expect(source.grouping.membersByKey.get('p:a')?.map(item => item.id)).toEqual([sid('a1')])
  })
})

describe('GroupingService', () => {
  function bench(sessions: readonly SessionSummary[] = [], items: readonly WorkspaceView[] = []) {
    const ctx = new Context()
    contexts.push(ctx)
    const sessionStore = createSnapshotStore<SessionListState>(list(...sessions))
    const workspaceStore = createSnapshotStore<WorkspaceSnapshot>({
      items, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    })
    ctx.provide('sessions', { list: sessionStore } as unknown as ISessions)
    ctx.provide('workspaces', { list: workspaceStore } as unknown as IWorkspaces)
    const service = new GroupingService(ctx)
    const source = service.snapshot({ orderBy: 'updated', savedOrder: {} })
    return { ctx, service, source, sessionStore, workspaceStore }
  }

  it('bounds the provider id to what a namespaced key can address', () => {
    const { service } = bench()
    expect(() => service.register({ id: '', resolve: () => undefined })).toThrow('unusable in a group key')
    expect(() => service.register({ id: 'a:b', resolve: () => undefined })).toThrow('unusable in a group key')
  })

  it('enumerates active provider keys and rejects a duplicate id', () => {
    const { service } = bench()
    service.register(prefixProvider('a'))
    service.register(otherProvider('z'))
    expect(service.providerIds()).toEqual(['p', 'q'])
    expect(() => service.register(prefixProvider('a'))).toThrow('already registered')
  })

  it('moves the revision on register and on dispose, and republishes the rows', () => {
    const { service, source } = bench([summary('a1')])
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)
    const before = source.getSnapshot()
    expect(service.revision()).toBe(0)

    const dispose = service.register(prefixProvider('a'))
    expect(service.revision()).toBe(1)
    expect(listener).toHaveBeenCalledTimes(1)
    const withProvider = source.getSnapshot()
    expect(withProvider).not.toBe(before)
    expect(withProvider.grouping.rows.map(row => row.key)).toEqual(['p:a'])
    // One derivation per revision: a second read reuses the published source.
    expect(source.getSnapshot()).toBe(withProvider)

    dispose()
    expect(service.revision()).toBe(2)
    expect(source.getSnapshot().grouping.rows).toEqual([])
    // Disposal is idempotent and a second call must not move the revision again.
    dispose()
    expect(service.revision()).toBe(2)
    unsubscribe()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('republishes when the Session list or the Workspace baseline moves', () => {
    const { service, source, sessionStore, workspaceStore } = bench([summary('a1', { updatedAt: 1 })])
    service.register(prefixProvider('a'))
    const first = source.getSnapshot()
    expect(first.grouping.rows.map(row => row.key)).toEqual(['p:a'])
    expect(source.getSnapshot()).toBe(first)
    sessionStore.set(list(summary('a1', { updatedAt: 1 }), summary('a2', { updatedAt: 2 })))
    const second = source.getSnapshot()
    expect(second).not.toBe(first)
    expect(second.orders['p:a']).toEqual([sid('a2'), sid('a1')])
    // A Workspace baseline move is part of the derivation's inputs, so the
    // published source is replaced and its Workspace accounts follow it.
    workspaceStore.set({
      items: [workspace('w', ['a1'])], archivedSessionIds: [], pinnedSessionIds: [],
      state: 'idle', phase: 'ready', error: null,
    })
    const third = source.getSnapshot()
    expect(third).not.toBe(second)
    expect(third.grouping.rows.map(row => row.key)).toEqual(['p:a'])
    expect(source.getSnapshot()).toBe(third)
  })

  it('resolves a Session through the registered providers', () => {
    const { service } = bench()
    service.register(nestedProvider())
    expect(service.resolve(summary('a1'))?.map(element => element.key)).toEqual(['top', 'leaf'])
    expect(service.resolve(summary('b1'))).toBeUndefined()
  })

  it('keeps each subscription independent of the others', () => {
    const { service, source } = bench()
    const first = vi.fn()
    const second = vi.fn()
    const off = source.subscribe(first)
    source.subscribe(second)
    service.register(prefixProvider('a'))
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    off()
    service.register(otherProvider('z'))
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
  })

  describe('drop dispatch', () => {
    const drop = (
      source: GroupingRowIdentity,
      target: GroupingRowIdentity,
    ): GroupingRowDrop => ({ sessionId: sid('a1'), source, target })
    const claimed: GroupingRowIdentity = { key: 'p:home', providerId: 'p', label: 'Home' }
    const releasing: GroupingRowIdentity = { key: 'w', label: 'aweave' }

    it('routes a drop onto a provider row to that provider', () => {
      const { service } = bench()
      const handler = vi.fn()
      service.register({ id: 'p', resolve: () => undefined, drop: handler })
      const event = drop(claimed, { key: 'q:home', providerId: 'q', label: 'Other' })
      expect(service.canDrop(event)).toBe(false)
      const own = drop(claimed, { key: 'p:other', providerId: 'p', label: 'Other' })
      expect(service.canDrop(own)).toBe(true)
      service.drop(own)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith(own)
    })

    it('routes a drop onto a core row back to the provider the Session came from', () => {
      const { service } = bench()
      const handler = vi.fn()
      service.register({ id: 'p', resolve: () => undefined, drop: handler })
      const event = drop(claimed, releasing)
      expect(service.canDrop(event)).toBe(true)
      service.drop(event)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith(event)
    })

    it('refuses a core row when no provider claims the Session', () => {
      const { service } = bench()
      const handler = vi.fn()
      service.register({ id: 'p', resolve: () => undefined, drop: handler })
      const event = drop({ key: 'w', label: 'aweave' }, releasing)
      expect(service.canDrop(event)).toBe(false)
      // A row with no provider behind it is refused rather than handed to
      // whichever provider happens to be registered.
      service.drop(event)
      expect(handler).not.toHaveBeenCalled()
    })

    it('refuses a row whose provider is not registered, and neither provider sees the drop', () => {
      const { service } = bench()
      const handler = vi.fn()
      service.register({ id: 'p', resolve: () => undefined, drop: handler })
      const unknownTarget = drop(claimed, { key: 'gone:x', providerId: 'gone' })
      expect(service.canDrop(unknownTarget)).toBe(false)
      // The release path too: a Session may outlive the provider that claimed it.
      const unknownSource = drop({ key: 'gone:home', providerId: 'gone' }, releasing)
      expect(service.canDrop(unknownSource)).toBe(false)
      // A refusal is reported by canDrop and then dispatches nothing at all.
      service.drop(unknownTarget)
      service.drop(unknownSource)
      expect(handler).not.toHaveBeenCalled()
      service.drop(drop(claimed, releasing))
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('refuses a provider row whose provider declares no drop handler', () => {
      const { service } = bench()
      service.register(prefixProvider('a'))
      const event = drop({ key: 'q:b' }, { key: 'p:a', providerId: 'p', label: 'row-a' })
      expect(service.canDrop(event)).toBe(false)
      // Dropping a refused event changes nothing and calls nothing.
      service.drop(event)
    })
  })
})

describe('deriveGroups with a grouping provider', () => {
  const view = (expandedGroups: readonly string[], providerRowOrder?: readonly string[]): TreeView => ({
    expandedGroups,
    ...(providerRowOrder === undefined ? {} : { providerRowOrder }),
  })

  it('leads the tree with provider rows carrying their label and no Workspace identity', () => {
    const sessions = [summary('a1'), summary('b1')]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', ['a1', 'b1'])], noRows, noStatuses,
      view(['p:a', 'w']), sourceOf([prefixProvider('a')], sessions),
    )
    expect(groups.map(group => group.key)).toEqual(['p:a', 'w'])
    expect(groups[0]).toMatchObject({
      label: 'row-a', workspaceId: undefined, cwd: undefined, createdAt: undefined,
      sessionCount: 1, expanded: true, containsCurrent: false,
    })
    expect(groups[0]?.sessions.map(row => row.id)).toEqual([sid('a1')])
    expect(groups[1]?.sessions.map(row => row.id)).toEqual([sid('b1')])
  })

  it('nests a two-level path root first and keeps the Workspace for the unclaimed Session', () => {
    const sessions = [summary('a1'), summary('b1')]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', ['a1', 'b1'])], noRows, noStatuses,
      view(['p:top', 'p:top:leaf', 'w']), sourceOf([nestedProvider()], sessions),
    )
    expect(groups.map(group => group.key)).toEqual(['p:top', 'p:top:leaf', 'w'])
    expect(groups[0]).toMatchObject({ key: 'p:top', label: 'Top', sessionCount: 0 })
    expect(groups[1]).toMatchObject({ key: 'p:top:leaf', label: 'Leaf', sessionCount: 1 })
    expect(groups[1]?.sessions.map(row => row.id)).toEqual([sid('a1')])
    expect(groups[2]?.sessions.map(row => row.id)).toEqual([sid('b1')])
  })

  it('derives the own-member working fact for a folded provider row', () => {
    const worker = summary('a1', { running: true })
    const groups = deriveGroups(
      list(worker), [], noRows, noStatuses, view([]), sourceOf([prefixProvider('a')], [worker]),
    )
    expect(groups[0]).toMatchObject({ key: 'p:a', expanded: false, sessionCount: 1, anyWorking: true })
    // The fold still hides the member rows the fact was derived from.
    expect(groups[0]?.sessions).toEqual([])
  })

  it('excludes a parked provider member from the working fact', () => {
    const parked = summary('a1')
    const statuses: SessionStatusSnapshot = new Map([[parked.id, {
      running: true,
      pendingInteraction: { key: 'question:1', kind: 'question', sessionId: parked.id } as SessionPendingInteraction,
      completionUnread: false,
      completionFailed: false,
    }]])
    const groups = deriveGroups(
      list(parked), [], noRows, statuses, view([]), sourceOf([prefixProvider('a')], [parked]),
    )
    expect(groups[0]?.anyWorking).toBe(false)
  })

  it('counts a provider member running only subagents, and not an idle one', () => {
    const parent = summary('a1')
    const child = summary('a1-child', { origin: 'subagent', running: true })
    const sessions = { ...list(parent, child), projectionsBySession: { [parent.id]: catalog(child.id) } }
    const groups = deriveGroups(
      sessions, [], noRows, noStatuses, view([]), sourceOf([prefixProvider('a')], [parent]),
    )
    expect(groups[0]?.anyWorking).toBe(true)
    const idle = summary('a2')
    const quiet = deriveGroups(
      list(idle), [], noRows, noStatuses, view([]), sourceOf([prefixProvider('a')], [idle]),
    )
    expect(quiet[0]?.anyWorking).toBe(false)
  })

  it('drops a Workspace group whose visible members were all claimed', () => {
    const groups = deriveGroups(
      list(summary('a1')), [workspace('w', ['a1'])], noRows, noStatuses, view([]),
      sourceOf([prefixProvider('a')], [summary('a1')]),
    )
    expect(groups.map(group => group.key)).toEqual(['p:a'])
  })

  it('keeps an unclaimed Session on the core grouping', () => {
    const sessions = [summary('a1'), summary('z9')]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', ['a1'])], noRows, noStatuses, view(['w', '']),
      sourceOf([prefixProvider('a')], sessions),
    )
    // z9 is loose in the core tree because no Workspace accounts for it.
    expect(groups.map(group => group.key)).toEqual(['p:a', ''])
    expect(groups[1]?.sessions.map(row => row.id)).toEqual([sid('z9')])
    expect(groups[1]).toMatchObject({ workspaceId: undefined, label: '' })
  })

  it('marks the provider row holding the selected Session, and not its ancestor', () => {
    const sessions = [summary('a1', { retainedBy: { mainView: 1 } })]
    const groups = deriveGroups(
      list(...sessions), [], noRows, noStatuses, view(['p:top', 'p:top:leaf']),
      sourceOf([nestedProvider()], sessions),
    )
    expect(groups.find(group => group.key === 'p:top:leaf')?.containsCurrent).toBe(true)
    expect(groups.find(group => group.key === 'p:top')?.containsCurrent).toBe(false)
  })

  it('keeps the selected Session on its Workspace group when no provider claims it', () => {
    const sessions = [summary('b1', { retainedBy: { mainView: 1 } })]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', ['b1'])], noRows, noStatuses, view(['w']),
      sourceOf([nestedProvider()], sessions),
    )
    expect(groups.find(group => group.key === 'w')?.containsCurrent).toBe(true)
  })

  it('finds the selected Session on the second provider row it scans', () => {
    const sessions = [summary('a1'), summary('b1', { retainedBy: { mainView: 1 } })]
    const groups = deriveGroups(
      list(...sessions), [], noRows, noStatuses, view(['p:a', 'q:b']),
      sourceOf([prefixProvider('a'), otherProvider('b')], sessions),
    )
    // The scan opens on `p:a`, which does not hold the Session, and answers
    // with the row that does.
    expect(groups.find(group => group.key === 'p:a')?.containsCurrent).toBe(false)
    expect(groups.find(group => group.key === 'q:b')?.containsCurrent).toBe(true)
  })

  it('emits a claimed Session once, under its provider row, when no Workspace accounts for it', () => {
    const sessions = [summary('a1')]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', [])], noRows, noStatuses,
      view(['p:a', '']), sourceOf([prefixProvider('a')], sessions),
    )
    // The claimed Session is a member of the provider row and of nothing else:
    // no Workspace accounts for it, and it never becomes a loose Session.
    expect(groups.filter(group => group.sessions.length > 0).map(group => group.key)).toEqual(['p:a'])
    expect(groups[0]?.sessions.map(row => row.id)).toEqual([sid('a1')])
    const ungrouped = groups.find(group => group.key === UNGROUPED_KEY)
    expect(ungrouped === undefined || ungrouped.sessions.length === 0).toBe(true)
  })

  it('keeps an unclaimed Session no Workspace accounts for in the Ungrouped bucket', () => {
    const sessions = [summary('a1'), summary('z9')]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', [])], noRows, noStatuses,
      view(['p:a', '']), sourceOf([prefixProvider('a')], sessions),
    )
    // z9 is neither claimed nor accounted: the guard over-filters nothing.
    const ungrouped = groups.find(group => group.key === UNGROUPED_KEY)
    expect(ungrouped?.sessions.map(row => row.id)).toEqual([sid('z9')])
    expect(groups.find(group => group.key === 'p:a')?.sessions.map(row => row.id)).toEqual([sid('a1')])
  })

  it('derives the core grouping unchanged when the caller passes an absent source', () => {
    const sessions = [summary('w1'), summary('z9')]
    const workspaces = [workspace('w', ['w1'])]
    // The optional parameter omitted entirely — the shape every non-grouped
    // caller uses — and the explicit absent source agree row for row.
    const omitted = deriveGroups(
      list(...sessions), workspaces, noRows, noStatuses, view(['w', '']),
    )
    const absent = deriveGroups(
      list(...sessions), workspaces, noRows, noStatuses, view(['w', '']), undefined,
    )
    expect(omitted).toEqual(absent)
    expect(omitted.map(group => group.key)).toEqual(['w', UNGROUPED_KEY])
    expect(omitted[0]?.sessions.map(row => row.id)).toEqual([sid('w1')])
    expect(omitted[1]?.sessions.map(row => row.id)).toEqual([sid('z9')])
  })

  it('folds a provider row like a Workspace group: no Sessions while the count stays truthful', () => {
    const sessions = [summary('a1'), summary('a2')]
    // The same row derived twice, once folded and once open: only the visible
    // rows differ, exactly as the core Workspace branch behaves.
    const folded = deriveGroups(
      list(...sessions), [], noRows, noStatuses, view([]), sourceOf([prefixProvider('a')], sessions),
    )
    expect(folded[0]).toMatchObject({ expanded: false, sessionCount: 2, sessions: [] })
    const opened = deriveGroups(
      list(...sessions), [], noRows, noStatuses, view(['p:a']), sourceOf([prefixProvider('a')], sessions),
    )
    expect(opened[0]).toMatchObject({ expanded: true, sessionCount: 2 })
    expect(opened[0]?.sessions.map(row => row.id)).toEqual([sid('a1'), sid('a2')])
  })

  it('keeps a provider row out of the Workspace id space when the two would collide', () => {
    // The provider id equals the Workspace id, so only the namespace keeps the
    // provider row addressable as its own account.
    const collisions: GroupingProvider = {
      id: 'w',
      resolve: session => [{ key: session.id.slice(0, 1), label: `w-${session.id.slice(0, 1)}` }],
    }
    const sessions = [summary('a1'), summary('b1')]
    const groups = deriveGroups(
      list(...sessions), [workspace('w', ['a1', 'b1'])], noRows, noStatuses,
      view(['w:a', 'w:b']), sourceOf([collisions], sessions),
    )
    expect(groups.map(group => group.key)).toEqual(['w:a', 'w:b'])
    expect(groups[0]?.workspaceId).toBeUndefined()
    expect(groups.some(group => group.workspaceId === wid('w'))).toBe(false)
  })

  it('does not consult providers when no source is supplied', () => {
    const groups = deriveGroups(
      list(summary('a1')), [workspace('w', ['a1'])], noRows, noStatuses, view(['w']),
    )
    expect(groups.map(group => group.key)).toEqual(['w'])
    expect(groups[0]?.sessions.map(row => row.id)).toEqual([sid('a1')])
  })

  it('hides an archived Session from a provider row while the archived filter excludes it', () => {
    const sessions = [summary('a1'), summary('a2')]
    const groups = deriveGroups(
      list(...sessions), [], { ...noRows, archivedSessionIds: [sid('a2')] }, noStatuses, view(['p:a']),
      sourceOf([prefixProvider('a')], sessions),
    )
    expect(groups[0]?.sessions.map(row => row.id)).toEqual([sid('a1')])
    expect(groups[0]?.sessionCount).toBe(1)
  })

  it('lists a provider row whose members are all archived under the archived-only filter', () => {
    const sessions = [summary('a1', { blank: true })]
    const groups = deriveGroups(
      list(...sessions), [], { ...noRows, archivedSessionIds: [sid('a1')], archivedFilter: 'only' },
      noStatuses, view(['p:a']), sourceOf([prefixProvider('a')], sessions),
    )
    // The provider row is not a Workspace, so the archived-only empty-group rule
    // does not apply to it; its blank member stays hidden by the visibility rule.
    expect(groups.map(group => group.key)).toEqual(['p:a'])
    expect(groups[0]?.sessions).toEqual([])
  })

  describe('human-authored provider row order', () => {
    const sessions = [summary('a1'), summary('b1')]
    const keysOf = (saved?: readonly string[]): string[] => deriveGroups(
      list(...sessions), [], noRows, noStatuses, view([], saved),
      sourceOf([prefixProvider('a'), otherProvider('b')], sessions),
    ).map(group => group.key)

    it('keeps every provider order when nothing was saved', () => {
      expect(keysOf()).toEqual(['p:a', 'q:b'])
      expect(keysOf([])).toEqual(['p:a', 'q:b'])
    })

    it('leads with the saved rows in saved order and appends the rest by provider order then key', () => {
      // Four rows of one provider: `p:b` is saved and leads. Of the rest `p:c`
      // declares order -1 and `p:a`/`p:d` tie at 0, so the key decides between
      // those two — the declared order and the key clause in one render.
      const provider: GroupingProvider = {
        id: 'p',
        resolve: session => [{
          key: session.id.slice(0, 1),
          label: session.id,
          order: session.id === 'c1' ? -1 : 0,
        }],
      }
      const claimed = [summary('a1'), summary('b1'), summary('c1'), summary('d1')]
      const keys = deriveGroups(
        list(...claimed), [], noRows, noStatuses, view([], ['p:b']), sourceOf([provider], claimed),
      ).map(group => group.key)
      expect(keys).toEqual(['p:b', 'p:c', 'p:a', 'p:d'])
    })

    it('ignores a saved row that no longer exists', () => {
      expect(keysOf(['p:gone', 'q:b'])).toEqual(['q:b', 'p:a'])
    })

    it('keeps one copy of a repeated saved key', () => {
      expect(keysOf(['q:b', 'q:b'])).toEqual(['q:b', 'p:a'])
    })

    it('moves root rows only, and each root keeps its own subtree', () => {
      const nested = [summary('a1'), summary('b1')]
      const nestedKeys = (saved: readonly string[]): string[] => deriveGroups(
        list(...nested), [], noRows, noStatuses, view([], saved),
        sourceOf([nestedProvider(), otherProvider('b')], nested),
      ).map(group => group.key)
      // p:top declares order 5 and q:b order 0, so q:b leads; a saved key that
      // names the nested row is not a root key and is ignored.
      expect(nestedKeys(['p:top:leaf'])).toEqual(['q:b', 'p:top', 'p:top:leaf'])
      // Saving the root moves the whole subtree with it.
      expect(nestedKeys(['p:top'])).toEqual(['p:top', 'p:top:leaf', 'q:b'])
    })
  })
})

describe('groupKeyOf', () => {
  it('answers the claimed row key and the ungrouped bucket otherwise', () => {
    const input: GroupingInput = {
      providers: [prefixProvider('a')], list: list(summary('a1'), summary('z9')), workspaces: [], expandedGroups: [],
    }
    const data = deriveGroupingData(input)
    expect(groupKeyOf(data, sid('a1'))).toBe('p:a')
    expect(groupKeyOf(data, sid('z9'))).toBe('')
  })
})

describe('ownsGroup', () => {
  it('claims a Session for a provider row, including one the rows render conditionally', () => {
    const source = sourceOf([prefixProvider('a')], [summary('a1'), summary('a2', { blank: true })])
    expect(ownsGroup(source, sid('a1'))).toBe(true)
    // A blank Session is still claimed, so the Workspace account must not take it back.
    expect(ownsGroup(source, sid('a2'))).toBe(true)
    expect(ownsGroup(undefined, sid('a1'))).toBe(false)
  })
})

describe('pin order through the seam', () => {
  it('fronts a claimed Session in its provider row and leaves the Workspace account alone', () => {
    const sessions = [summary('a1'), summary('b1')]
    const workspaces = [workspace('w', ['a1', 'b1'])]
    const source = sourceOf([prefixProvider('a')], sessions)
    const listState = list(...sessions)
    expect(pinOrderAccounts(workspaces, sid('a1'), source)).toEqual(['p:a', FLAT_ORDER])
    expect(pinOrderAccounts(workspaces, sid('b1'), source)).toEqual(['w', FLAT_ORDER])
    const order = pinOrderSource(
      workspaces, listState, { pinnedSessionIds: [], archivedSessionIds: [] }, source,
    )
    // The claimed Session is a member of its provider row only.
    expect(Object.keys(order.members).sort()).toEqual(['', FLAT_ORDER, 'p:a', 'w'])
    expect(order.members['p:a']).toEqual([sid('a1')])
    expect(order.members.w).toEqual([sid('b1')])
    expect(order.members['']).toEqual([])
  })

  it('accounts a hidden claimed Session in its provider row, not in Ungrouped', () => {
    const sessions = [summary('a1', { blank: true })]
    const workspaces = [workspace('w', ['a1'])]
    const source = sourceOf([prefixProvider('a')], sessions)
    const order = pinOrderSource(
      workspaces, list(...sessions), { pinnedSessionIds: [], archivedSessionIds: [] }, source,
    )
    expect(order.members['p:a']).toEqual([sid('a1')])
    expect(order.members.w).toEqual([])
    expect(order.members['']).toEqual([])
  })

  it('leaves every account on the core grouping when no provider is registered', () => {
    const sessions = [summary('a1'), summary('z9')]
    const workspaces = [workspace('w', ['a1'])]
    const order = pinOrderSource(
      workspaces, list(...sessions), { pinnedSessionIds: [], archivedSessionIds: [] },
    )
    expect(Object.keys(order.members).sort()).toEqual(['', FLAT_ORDER, 'w'])
    expect(order.members.w).toEqual([sid('a1')])
    expect(order.members['']).toEqual([sid('z9')])
    expect(pinOrderAccounts(workspaces, sid('z9'))).toEqual(['', FLAT_ORDER])
  })
})
