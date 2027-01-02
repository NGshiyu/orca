// Helper passes for incremental TerminalSurfaceIndex updates: route-change merging and share diff planning.

import { parseExecutionHostId } from '#shared/execution-host/execution-host'
import type { WorkspaceSessionPartitionId } from '#shared/workspace-session/teammate-homes-session-partition'
import type { LoadedWorkspaceLayoutRead } from '#shared/workspace-layout/persistence/workspace-layout-load-types'
import type { WorkspaceLayout } from '#shared/workspace-layout/workspace-layout-model'
import type { ProjectedWorkspaceEntry } from './projected-workspaces-by-worktree'
import type { WorkspaceSurfaceCache, WorkspaceSurfaces } from './terminal-surface-workspaces'
import {
  addedMatchingPty,
  removedMatchingHeldTabOrPty,
  shareMatchesHeldTabOrPty
} from './terminal-surface-splice-plan'
import type { IncrementalSurfaceState } from './terminal-surface-incremental'
import type {
  RuntimeProjectedUpdate,
  TouchedPartition
} from './terminal-surface-incremental-runtime'

export type OwnedChangeItem = RuntimeProjectedUpdate & {
  hostId: WorkspaceSessionPartitionId
  partition: LoadedWorkspaceLayoutRead
  slot: number
  oldShare: WorkspaceSurfaces
}

export type OwnedMoveItem = OwnedChangeItem & {
  insertSlot: number
  orderIndex: number
}

export type PendingAdditionItem = {
  key: string
  partitionIndex: number
  hostId: WorkspaceSessionPartitionId
  partition: LoadedWorkspaceLayoutRead
  workspace: WorkspaceLayout
  insertSlot?: number
  orderIndex?: number
}

type PlannedReplacedShare = {
  key: string
  slot: number
  oldShare: WorkspaceSurfaces
  newShare: WorkspaceSurfaces
}

type PlannedOwnedAddition = {
  key: string
  partitionIndex: number
  workspace: WorkspaceLayout
  insertSlot: number
  orderIndex: number
  newShare: WorkspaceSurfaces
}

type PlannedOwnedMove = OwnedMoveItem & {
  newShare: WorkspaceSurfaces
}

function partitionEndSlot(
  ownedCountByPartition: readonly number[],
  partitionIndex: number
): number {
  let slot = 0
  for (let i = 0; i <= partitionIndex; i++) {
    slot += ownedCountByPartition[i] ?? 0
  }
  return slot
}

/** Merge route-changed keys into touched non-runtime partitions; false when a runtime partition is affected. */
export function mergeRouteChangedPartitions(args: {
  touched: TouchedPartition[]
  hostIds: readonly WorkspaceSessionPartitionId[]
  loaded: readonly (LoadedWorkspaceLayoutRead | null)[]
  projectedFrom: readonly (LoadedWorkspaceLayoutRead | null)[]
  routes: ReadonlyMap<string, WorkspaceSessionPartitionId | null>
  shareIndexByKey: ReadonlyMap<string, number>
  routeChangedKeys: ReadonlySet<string> | undefined
}): boolean {
  const { touched, hostIds, loaded, projectedFrom, routes, shareIndexByKey, routeChangedKeys } =
    args
  if (!routeChangedKeys || routeChangedKeys.size === 0) {
    return true
  }
  const touchedByPartition = new Map<number, TouchedPartition>(
    touched.map((entry) => [entry.partitionIndex, entry])
  )
  for (const key of routeChangedKeys) {
    for (let i = 0; i < hostIds.length; i++) {
      const partition = loaded[i]
      const prev = projectedFrom[i]
      if (!partition || !prev) {
        continue
      }
      const hostId = hostIds[i]!
      const hasKey =
        Object.hasOwn(partition.layout.workspaces, key) ||
        (shareIndexByKey.has(key) && routes.get(key) === hostId)
      if (!hasKey) {
        continue
      }
      if (parseExecutionHostId(hostId)?.kind === 'runtime') {
        return false
      }
      let entry = touchedByPartition.get(i)
      if (!entry) {
        entry = {
          partitionIndex: i,
          hostId,
          isRuntime: false,
          moved: false,
          prev,
          partition,
          keys: new Set<string>()
        }
        touchedByPartition.set(i, entry)
        touched.push(entry)
      }
      entry.keys.add(key)
    }
  }
  if (touched.length > 1) {
    touched.sort((a, b) => a.partitionIndex - b.partitionIndex)
  }
  return true
}

/** Sorts new workspaces by host, then by their place in that host's layout. */
function orderAsInLayouts(pendingAdditions: PendingAdditionItem[]): void {
  if (pendingAdditions.length <= 1) {
    return
  }
  const keyIndexByPartition = new Map<number, Map<string, number>>()
  for (const addition of pendingAdditions) {
    if (!keyIndexByPartition.has(addition.partitionIndex)) {
      const order = new Map<string, number>()
      const keys = Object.keys(addition.partition.layout.workspaces)
      for (let i = 0; i < keys.length; i++) {
        order.set(keys[i]!, i)
      }
      keyIndexByPartition.set(addition.partitionIndex, order)
    }
  }
  pendingAdditions.sort((a, b) => {
    if (a.partitionIndex !== b.partitionIndex) {
      return a.partitionIndex - b.partitionIndex
    }
    const order = keyIndexByPartition.get(a.partitionIndex)!
    return (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0)
  })
}

/** Notes the share's tabs for its workspace; false when a tab belongs to another one. */
function claimTabs(
  share: WorkspaceSurfaces,
  key: string,
  allowedOwner: string | undefined,
  tabOwnerByTabId: ReadonlyMap<string, string>,
  newTabOwners: Map<string, string>
): boolean {
  for (const tab of share.tabs) {
    const existingOwner = tabOwnerByTabId.get(tab.tabId)
    if (
      newTabOwners.has(tab.tabId) ||
      (existingOwner !== undefined && existingOwner !== allowedOwner)
    ) {
      return false
    }
    newTabOwners.set(tab.tabId, key)
  }
  return true
}

function projectExistingShare(
  item: OwnedChangeItem,
  requireClaimWhenUnchanged: boolean,
  titles: boolean,
  workspaceSurfaces: WorkspaceSurfaceCache,
  state: IncrementalSurfaceState,
  newTabOwners: Map<string, string>
): WorkspaceSurfaces | null {
  const newShare = workspaceSurfaces.updateOne(
    item.hostId,
    item.partition,
    item.key,
    item.workspace,
    titles
  )
  if (newShare !== item.oldShare) {
    if (
      removedMatchingHeldTabOrPty(
        item.oldShare,
        newShare,
        state.spillCandidateTabIds,
        state.spillCandidatePtyIds
      ) ||
      addedMatchingPty(item.oldShare, newShare, state.spillHeldPtyIds)
    ) {
      return null
    }
  } else if (!requireClaimWhenUnchanged) {
    return newShare
  }
  if (!claimTabs(newShare, item.key, item.key, state.tabOwnerByTabId, newTabOwners)) {
    workspaceSurfaces.clear()
    return null
  }
  return newShare
}

/** Project updated, moved, and inserted owned workspace shares, validating spill and tab-owner invariants. */
export function computeOwnedReplacementsAndAdditions(args: {
  ownedChanges: readonly OwnedChangeItem[]
  ownedMoves?: readonly OwnedMoveItem[]
  pendingAdditions: PendingAdditionItem[]
  titles: boolean
  workspaceSurfaces: WorkspaceSurfaceCache
  state: IncrementalSurfaceState
}): {
  replaced: PlannedReplacedShare[]
  ownedMoves: PlannedOwnedMove[]
  ownedAdditions: PlannedOwnedAddition[]
} | null {
  const { ownedChanges, ownedMoves = [], pendingAdditions, titles, workspaceSurfaces, state } = args
  const {
    tabOwnerByTabId,
    ownedCountByPartition,
    spillCandidateTabIds,
    spillCandidatePtyIds,
    spillHeldPtyIds
  } = state
  const replaced: PlannedReplacedShare[] = []
  const newTabOwners = new Map<string, string>()
  for (const change of ownedChanges) {
    const newShare = projectExistingShare(
      change,
      false,
      titles,
      workspaceSurfaces,
      state,
      newTabOwners
    )
    if (!newShare) {
      return null
    }
    if (newShare !== change.oldShare) {
      replaced.push({ key: change.key, slot: change.slot, oldShare: change.oldShare, newShare })
    }
  }
  const plannedMoves: PlannedOwnedMove[] = []
  for (const move of ownedMoves) {
    const newShare = projectExistingShare(
      move,
      true,
      titles,
      workspaceSurfaces,
      state,
      newTabOwners
    )
    if (!newShare) {
      return null
    }
    plannedMoves.push({ ...move, newShare })
  }
  orderAsInLayouts(pendingAdditions)
  const ownedAdditions: PlannedOwnedAddition[] = []
  for (let i = 0; i < pendingAdditions.length; i++) {
    const addition = pendingAdditions[i]!
    const newShare = workspaceSurfaces.updateOne(
      addition.hostId,
      addition.partition,
      addition.key,
      addition.workspace,
      titles
    )
    if (
      shareMatchesHeldTabOrPty(newShare, spillCandidateTabIds, spillCandidatePtyIds) ||
      shareMatchesHeldTabOrPty(newShare, spillCandidateTabIds, spillHeldPtyIds)
    ) {
      return null
    }
    if (!claimTabs(newShare, addition.key, undefined, tabOwnerByTabId, newTabOwners)) {
      workspaceSurfaces.clear()
      return null
    }
    ownedAdditions.push({
      key: addition.key,
      partitionIndex: addition.partitionIndex,
      workspace: addition.workspace,
      insertSlot:
        addition.insertSlot ?? partitionEndSlot(ownedCountByPartition, addition.partitionIndex),
      orderIndex: addition.orderIndex ?? i,
      newShare
    })
  }
  return { replaced, ownedMoves: plannedMoves, ownedAdditions }
}

export function recordProjectedUpdates(args: {
  ownedChanges: readonly OwnedChangeItem[]
  ownedMoves?: readonly RuntimeProjectedUpdate[]
  runtimeProjectedUpdates: readonly RuntimeProjectedUpdate[]
  projectedWorkspaces: Map<string, ProjectedWorkspaceEntry>
  changedWorktreeIds: string[]
}): void {
  const {
    ownedChanges,
    ownedMoves = [],
    runtimeProjectedUpdates,
    projectedWorkspaces,
    changedWorktreeIds
  } = args
  const record = (u: RuntimeProjectedUpdate): void => {
    projectedWorkspaces.set(u.workspace.worktreeId, {
      key: u.key,
      workspace: u.workspace,
      partitionIndex: u.partitionIndex
    })
  }
  for (const u of [...ownedChanges, ...ownedMoves]) {
    changedWorktreeIds.push(u.workspace.worktreeId)
    if (projectedWorkspaces.get(u.workspace.worktreeId)?.key === u.key) {
      record(u)
    }
  }
  runtimeProjectedUpdates.forEach(record)
}

export function planAbsentOwnedKey(args: {
  key: string
  partitionIndex: number
  hostId: WorkspaceSessionPartitionId
  slot: number | undefined
  elsewhere: boolean
  routes: ReadonlyMap<string, WorkspaceSessionPartitionId | null>
  state: IncrementalSurfaceState
  homeOf: (key: string) => WorkspaceSessionPartitionId | null
  ownedDeletions: {
    key: string
    partitionIndex: number
    slot: number
    oldShare: WorkspaceSurfaces
  }[]
  deletedWorktrees: Set<string>
  routesToDelete: Set<string>
}): boolean {
  const { key, partitionIndex, hostId, slot, elsewhere, routes, state, homeOf } = args
  if (slot !== undefined) {
    const oldShare = state.assembledFrom[slot]!
    if (
      routes.get(key) !== hostId ||
      (elsewhere && homeOf(key) !== hostId) ||
      shareMatchesHeldTabOrPty(oldShare, state.spillCandidateTabIds, state.spillCandidatePtyIds) ||
      (state.worktreeKeyCount.get(oldShare.worktreeId) ?? 0) > 1
    ) {
      return false
    }
    args.ownedDeletions.push({ key, partitionIndex, slot, oldShare })
    args.deletedWorktrees.add(oldShare.worktreeId)
    if (!elsewhere) {
      args.routesToDelete.add(key)
    }
    return true
  }
  if (routes.has(key)) {
    if (elsewhere) {
      return homeOf(key) === routes.get(key)
    }
    args.routesToDelete.add(key)
  }
  return true
}
