// Plans what one saved workspace of a local or SSH host means for the terminal surface index.

import type { WorkspaceSessionPartitionId } from '#shared/workspace-session/teammate-homes-session-partition'
import type { WorkspaceLayout } from '#shared/workspace-layout/workspace-layout-model'
import type { WorkspaceSurfaces } from './terminal-surface-workspaces'
import type { IncrementalSurfaceState } from './terminal-surface-incremental'
import type {
  OwnedChangeItem,
  OwnedMoveItem,
  PendingAdditionItem
} from './terminal-surface-incremental-plan'
import type { TouchedPartition } from './terminal-surface-incremental-runtime'
import { shareMatchesHeldTabOrPty } from './terminal-surface-splice-plan'

export type OwnedDeletionItem = {
  key: string
  partitionIndex: number
  slot: number
  oldShare: WorkspaceSurfaces
}

type MovedPartitionSlots = {
  readonly partitionStart: number
  readonly partitionEnd: number
  readonly surviving: readonly number[]
  readonly touchedPos: ReadonlyMap<string, { gap: number; order: number }>
}

export type OwnedKeyPlan = {
  routes: ReadonlyMap<string, WorkspaceSessionPartitionId | null>
  state: IncrementalSurfaceState
  homeOf: (key: string) => WorkspaceSessionPartitionId | null
  ownedChanges: OwnedChangeItem[]
  ownedDeletions: OwnedDeletionItem[]
  pendingAdditions: PendingAdditionItem[]
  routesToSet: Map<string, WorkspaceSessionPartitionId | null>
  addedOwnedWorktrees: Set<string>
  deletedWorktrees: Set<string>
  movedSlots: MovedPartitionSlots | null
}

/** Verify untouched owned keys kept relative order in a moved partition and map touched keys to anchor slots. */
export function planMovedPartitionSlots(
  touched: TouchedPartition,
  state: IncrementalSurfaceState
): MovedPartitionSlots | null {
  const { shareIndexByKey, ownedCountByPartition } = state
  let partitionStart = 0
  for (let i = 0; i < touched.partitionIndex; i++) {
    partitionStart += ownedCountByPartition[i] ?? 0
  }
  const partitionOwnedCount = ownedCountByPartition[touched.partitionIndex] ?? 0
  const partitionEnd = partitionStart + partitionOwnedCount
  const inPartition = (slot: number | undefined): slot is number =>
    slot !== undefined && slot >= partitionStart && slot < partitionEnd
  let touchedOldOwnedCount = 0
  for (const key of touched.keys) {
    if (inPartition(shareIndexByKey.get(key))) {
      touchedOldOwnedCount += 1
    }
  }
  const surviving: number[] = []
  const touchedPos = new Map<string, { gap: number; order: number }>()
  let lastUntouchedSlot = -1
  let order = 0
  for (const key of Object.keys(touched.partition.layout.workspaces)) {
    if (touched.keys.has(key)) {
      touchedPos.set(key, { gap: surviving.length, order: order++ })
      continue
    }
    const oldSlot = shareIndexByKey.get(key)
    if (inPartition(oldSlot)) {
      if (oldSlot <= lastUntouchedSlot) {
        return null
      }
      lastUntouchedSlot = oldSlot
      surviving.push(oldSlot)
    }
  }
  if (surviving.length + touchedOldOwnedCount !== partitionOwnedCount) {
    return null
  }
  return { partitionStart, partitionEnd, surviving, touchedPos }
}

/** Promote touched owned keys whose slot shifted (or shares a gap with an addition) into explicit moves. */
export function promoteMovedChanges(
  movedSlots: MovedPartitionSlots,
  partitionIndex: number,
  plan: OwnedKeyPlan,
  ownedMoves: OwnedMoveItem[]
): boolean {
  const {
    state: { worktreeKeyCount },
    ownedChanges,
    pendingAdditions
  } = plan
  const additionGaps = new Set(
    pendingAdditions
      .filter((a) => a.partitionIndex === partitionIndex)
      .map((a) => movedSlots.touchedPos.get(a.key)!.gap)
  )
  const changesByGap = new Map<number, OwnedChangeItem[]>()
  for (const change of ownedChanges) {
    if (change.partitionIndex === partitionIndex) {
      const { gap } = movedSlots.touchedPos.get(change.key)!
      const list = changesByGap.get(gap) ?? []
      list.push(change)
      changesByGap.set(gap, list)
    }
  }
  const promoted = new Set<OwnedChangeItem>()
  for (const [gap, group] of changesByGap) {
    group.sort(
      (a, b) => movedSlots.touchedPos.get(a.key)!.order - movedSlots.touchedPos.get(b.key)!.order
    )
    let prevSlot = gap > 0 ? movedSlots.surviving[gap - 1]! : movedSlots.partitionStart - 1
    const upper = movedSlots.surviving[gap] ?? movedSlots.partitionEnd
    let inPlace = !additionGaps.has(gap)
    for (const item of group) {
      if (!inPlace || item.slot <= prevSlot || item.slot >= upper) {
        inPlace = false
        break
      }
      prevSlot = item.slot
    }
    if (inPlace) {
      continue
    }
    for (const item of group) {
      if ((worktreeKeyCount.get(item.oldShare.worktreeId) ?? 0) > 1) {
        return false
      }
      promoted.add(item)
      ownedMoves.push({
        ...item,
        insertSlot: upper,
        orderIndex: movedSlots.touchedPos.get(item.key)!.order
      })
    }
  }
  if (promoted.size > 0) {
    ownedChanges.splice(
      0,
      ownedChanges.length,
      ...ownedChanges.filter((item) => !promoted.has(item))
    )
  }
  return true
}

/** Plans a workspace the host's layout holds; false when only a full rebuild can place it. */
export function planPresentOwnedKey(
  key: string,
  workspace: WorkspaceLayout,
  slot: number | undefined,
  touched: TouchedPartition,
  plan: OwnedKeyPlan
): boolean {
  const { hostId } = touched
  const home = plan.homeOf(key)
  const prevRoute = plan.routes.get(key)
  if (slot !== undefined && prevRoute === hostId && home !== hostId) {
    return planMoveToOtherHost(key, slot, home, touched, plan)
  }
  if (slot === undefined && home === hostId) {
    return planArrival(key, workspace, touched, plan)
  }
  if (home !== hostId) {
    if (!plan.routes.has(key) || prevRoute !== home) {
      plan.routesToSet.set(key, home)
    }
    return true
  }
  return prevRoute === hostId && planUpdateInPlace(key, workspace, slot, touched, plan)
}

function planMoveToOtherHost(
  key: string,
  slot: number,
  home: WorkspaceSessionPartitionId | null,
  { partitionIndex }: TouchedPartition,
  { state, ownedDeletions, deletedWorktrees, routesToSet }: OwnedKeyPlan
): boolean {
  const oldShare = state.assembledFrom[slot]!
  if (
    shareMatchesHeldTabOrPty(oldShare, state.spillCandidateTabIds, state.spillCandidatePtyIds) ||
    (state.worktreeKeyCount.get(oldShare.worktreeId) ?? 0) > 1
  ) {
    return false
  }
  ownedDeletions.push({ key, partitionIndex, slot, oldShare })
  deletedWorktrees.add(oldShare.worktreeId)
  routesToSet.set(key, home)
  return true
}

/** A workspace not shown yet; another key for the same worktree needs the full rebuild. */
function planArrival(
  key: string,
  workspace: WorkspaceLayout,
  { partitionIndex, hostId, prev, partition }: TouchedPartition,
  {
    state,
    pendingAdditions,
    routesToSet,
    addedOwnedWorktrees,
    deletedWorktrees,
    movedSlots
  }: OwnedKeyPlan
): boolean {
  if (
    Object.hasOwn(prev.layout.workspaces, key) ||
    (state.worktreeKeyCount.get(workspace.worktreeId) ?? 0) > 0 ||
    addedOwnedWorktrees.has(workspace.worktreeId) ||
    deletedWorktrees.has(workspace.worktreeId)
  ) {
    return false
  }
  addedOwnedWorktrees.add(workspace.worktreeId)
  routesToSet.set(key, hostId)
  const pos = movedSlots?.touchedPos.get(key)
  pendingAdditions.push({
    key,
    partitionIndex,
    hostId,
    partition,
    workspace,
    ...(pos
      ? {
          insertSlot: movedSlots!.surviving[pos.gap] ?? movedSlots!.partitionEnd,
          orderIndex: pos.order
        }
      : {})
  })
  return true
}

function planUpdateInPlace(
  key: string,
  workspace: WorkspaceLayout,
  slot: number | undefined,
  { partitionIndex, hostId, partition }: TouchedPartition,
  { state, ownedChanges }: OwnedKeyPlan
): boolean {
  const oldShare = slot !== undefined ? state.assembledFrom[slot] : undefined
  if (!oldShare || workspace.worktreeId !== oldShare.worktreeId) {
    return false
  }
  ownedChanges.push({
    partitionIndex,
    hostId,
    partition,
    key,
    workspace,
    slot: slot!,
    oldShare
  })
  return true
}
