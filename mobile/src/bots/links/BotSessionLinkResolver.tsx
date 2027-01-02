import { workspacePeerHref } from '../../navigation/workspace-peer-route'
import { useEffect, useEffectEvent, useRef } from 'react'
import { Alert } from 'react-native'
import { useRouter } from 'expo-router'
import { NewWorkspaceLoadingDrawer } from '../../new-workspace/NewWorkspaceLoadingDrawer'
import { useMobileTranslation } from '../../i18n/use-mobile-translation'
import { getUiIntlLocale } from '../../i18n/ui-intl-locale'
import { BOT_LINK_HOST_WAIT_MS, type BotLinkHostAnswers } from './use-bot-link-host-answers'
import type { BotSessionLinkTarget } from './bot-link-target'
import {
  abortWhenNotPending,
  botLinkPublishGeneration,
  type PendingBotLink
} from './pending-bot-link'
import { withoutRelayedTwins, type BotLinkComputerAnswer } from './bot-link-host-reads'
import { readWhileBotLinkConnected } from './bot-link-connection-read'
import { locateBotSessionLink } from './bot-session-link-locate'
import { botHomeWorktreeId, ensureBotHomeChat } from '../core/host-bots-read'
import {
  botMemberOtherChatLine,
  botLinkAmbiguousLine,
  botLinkMissingLine,
  botLinkOfflineLine,
  botLinkOpenFailureLine
} from './bot-link-copy'
import {
  botLinkComputerName,
  botLinkDisplayName,
  botLinkUnreachableNoticeLine,
  botLinkUpdateNoticeTitle,
  botLinkUpdateHostId,
  botLinkUpdatePress
} from './bot-link-notice'
import { botGroupRouteHref } from '../bot-group-room-host'
import { openBotSessionLink } from './bot-session-link-open'
import { useOpenMobileSession } from '../../session/use-open-mobile-session'
import { waitForRpcClientReconnected } from '../../transport/rpc/rpc-client-reconnect-wait'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { resolveBotLink } from '#shared/bots/links/bot-link-resolution'
import { chatPaneKey } from '#shared/agent-session/view/chat-pane-address'

type NotFoundNotice =
  | { kind: 'unavailable'; line: string }
  | { kind: 'update-needed'; names: (string | undefined)[]; pairedHostId: string | undefined }

/** What to say when no computer has the chat, from each computer's own answer about its bot. */
function notFoundNotice({
  t,
  botId,
  asked,
  computers,
  isOffline,
  nameOf
}: {
  t: ReturnType<typeof useMobileTranslation>
  botId: string
  asked: BotLinkComputerAnswer[]
  computers: BotLinkHostAnswers['computers']
  isOffline: (computer: BotLinkComputerAnswer) => boolean
  nameOf: (computer: BotLinkComputerAnswer) => string | undefined
}): NotFoundNotice {
  const listed = withoutRelayedTwins(asked, botId)
  const unreadable = listed.find((computer) => computer.answer.kind === 'unreadable')
  if (unreadable) {
    return { kind: 'unavailable', line: botLinkOpenFailureLine(t, nameOf(unreadable)) }
  }
  const unresolved = resolveBotLink(
    botId,
    listed.map((computer) => ({
      hostId: computer.key,
      answer: isOffline(computer) ? { kind: 'unreachable' as const } : computer.answer
    }))
  )
  if (unresolved.kind === 'pick') {
    const names = unresolved.matches.flatMap(({ hostId }) => {
      const computer = computers.get(hostId)
      return (computer && nameOf(computer)) ?? []
    })
    const allNamed = names.length === unresolved.matches.length
    return {
      kind: 'unavailable',
      line: botLinkAmbiguousLine(t, allNamed ? names : [], getUiIntlLocale())
    }
  }
  if (unresolved.kind === 'update-needed' || unresolved.kind === 'unreachable') {
    // Every matching host counts toward the notice, named or not.
    const names = unresolved.hostIds.map((id) => {
      const computer = computers.get(id)
      return computer && nameOf(computer)
    })
    const only = unresolved.hostIds.length === 1 ? computers.get(unresolved.hostIds[0]) : undefined
    if (unresolved.kind === 'update-needed') {
      return {
        kind: 'update-needed',
        names,
        pairedHostId: only && botLinkUpdateHostId(only, false)
      }
    }
    return {
      kind: 'unavailable',
      line:
        only && isOffline(only)
          ? botLinkOfflineLine(t, names[0])
          : botLinkUnreachableNoticeLine(t, names, getUiIntlLocale())
    }
  }
  const known = unresolved.kind === 'open' ? computers.get(unresolved.match.hostId) : undefined
  return {
    kind: 'unavailable',
    line: known ? botLinkOpenFailureLine(t, nameOf(known)) : botLinkMissingLine(t)
  }
}

export function BotSessionLinkResolver({
  link,
  target,
  gate,
  onDone,
  onFallBack
}: {
  /** The pending entry this resolver serves; its work stops once that entry is no longer pending. */
  link: PendingBotLink
  target: BotSessionLinkTarget
  gate: BotLinkHostAnswers
  onDone: () => void
  /** A thread link (no session) that several or no computers answer goes on as the plain bot link. */
  onFallBack: () => void
}) {
  const { hosts, answers, computers, clientFor, failed } = gate
  const openSession = useOpenMobileSession()
  const router = useRouter()
  const t = useMobileTranslation()
  const activeAttempt = useRef<AbortController | null>(null)
  const readClients = useEffectEvent(clientFor)
  const done = useEffectEvent(onDone)
  const fallBack = useEffectEvent(onFallBack)
  const open = useEffectEvent(openSession)
  const pairedNameOf = useEffectEvent((pairedHostId: string) =>
    botLinkDisplayName(hosts.find((host) => host.id === pairedHostId)?.name)
  )
  const nameOf = useEffectEvent((computer: BotLinkComputerAnswer) =>
    botLinkComputerName(computer, hosts.find((host) => host.id === computer.pairedHostId)?.name)
  )
  const unavailable = useEffectEvent((message: string) => {
    Alert.alert(t('bots.link.openFailed', 'Couldn’t open this link'), message)
  })
  const updateNeeded = useEffectEvent(
    (names: readonly (string | undefined)[], pairedHostId?: string) => {
      Alert.alert(
        botLinkUpdateNoticeTitle(t, names, getUiIntlLocale()),
        t('bots.link.needsNewerOrca', 'Opening this link needs a newer version.'),
        pairedHostId
          ? [
              { text: t('common.cancel', 'Cancel'), style: 'cancel' },
              {
                text: t('host.updateNotice.update', 'Update'),
                onPress: botLinkUpdatePress(pairedHostId, (href) => router.push(href))
              }
            ]
          : undefined
      )
    }
  )
  useEffect(() => {
    if (answers === null) {
      return
    }
    let live = true
    const attempt = new AbortController()
    activeAttempt.current = attempt
    const stopWatching = abortWhenNotPending(link, attempt)
    const isOffline = (computer: BotLinkComputerAnswer) =>
      readClients(computer.pairedHostId)?.getState() !== 'connected'
    const notOpenedLine = (
      computer: BotLinkComputerAnswer,
      failure?: Parameters<typeof botLinkOpenFailureLine>[2]
    ) =>
      isOffline(computer)
        ? botLinkOfflineLine(t, nameOf(computer))
        : botLinkOpenFailureLine(t, nameOf(computer), failure)
    void (async () => {
      let openingOn: BotLinkComputerAnswer | undefined
      let handedOff = false
      try {
        if (attempt.signal.aborted) {
          return
        }
        if (failed) {
          unavailable(botLinkOpenFailureLine(t, undefined))
          return
        }
        if (hosts.length === 0) {
          // Pair stays valid after this link is cleared, until a newer link is published.
          const generation = botLinkPublishGeneration()
          Alert.alert(
            t('bots.link.pairTitle', 'Pair a computer'),
            t(
              'bots.link.pairRequired',
              'To open this link, pair this phone with a computer, then open the link again.'
            ),
            [
              { text: t('common.cancel', 'Cancel'), style: 'cancel' },
              {
                text: t('bots.link.pairAction', 'Pair a computer'),
                onPress: () => {
                  if (botLinkPublishGeneration() === generation) {
                    router.push('/pair')
                  }
                }
              }
            ]
          )
          return
        }
        const asked = [...computers.values()].filter(
          (computer) => !target.hostKey || computer.key === target.hostKey
        )
        if (target.hostKey) {
          // The shared wait ended before the pick, so a picked computer mid-reconnect gets its own.
          await Promise.all(
            asked
              .map((computer) => readClients(computer.pairedHostId))
              .filter((client): client is RpcClient => client !== null)
              .map((client) =>
                waitForRpcClientReconnected(client, BOT_LINK_HOST_WAIT_MS, attempt.signal)
              )
          )
          if (!live || attempt.signal.aborted) {
            return
          }
        }
        const found = await locateBotSessionLink(target, asked, readClients, attempt.signal)
        if (!live || attempt.signal.aborted) {
          return
        }
        const thread = !target.sessionId && !(found.kind === 'failed' && found.unverified)
        if (thread && !target.hostKey && (found.kind === 'missing' || found.kind === 'ambiguous')) {
          handedOff = true
          fallBack()
          return
        }
        // A thread link lands on its bot's Home where that computer can't open the chat.
        const home =
          found.kind === 'home' ||
          (thread && (found.kind === 'update-needed' || found.kind === 'failed'))
            ? found.home
            : undefined
        if (home) {
          openingOn = home.computer
          if (!home.current()) {
            unavailable(notOpenedLine(home.computer))
            return
          }
          const opened = await readWhileBotLinkConnected(
            home.client,
            (signal) =>
              ensureBotHomeChat(home.client, home.bot.id, {
                signal,
                timeoutMs: 5000,
                budgetSpansConnect: true,
                failWhenDisconnected: true,
                beforeSend: () => {
                  if (!live || !home.current()) {
                    throw new Error('Opening superseded')
                  }
                }
              }),
            { signal: attempt.signal }
          )
          if (live && !attempt.signal.aborted && home.current()) {
            if (opened.unverified) {
              return unavailable(botLinkOpenFailureLine(t, nameOf(home.computer)))
            }
            open({
              hostId: home.computer.pairedHostId,
              executionHost: home.computer.executionHost,
              expectedPeerFingerprint: home.computer.peer,
              worktreeId: botHomeWorktreeId(home.bot),
              name: home.bot.name,
              ...(opened.sessionId ? { paneKey: chatPaneKey(opened.sessionId) } : {})
            })
            if (found.kind === 'home' && home.bot.shareViewer?.role === 'member') {
              Alert.alert(
                t('bots.member.otherChat', 'You can’t open this chat'),
                botMemberOtherChatLine(t, home.bot)
              )
            }
          }
        } else if (found.kind === 'update-needed') {
          const { computer } = found.home
          const servingHost = found.servingHost === true
          // The serving computer, or the bot's own: only the paired computer itself offers Update.
          updateNeeded(
            [servingHost ? pairedNameOf(computer.pairedHostId) : nameOf(computer)],
            botLinkUpdateHostId(computer, servingHost)
          )
        } else if (found.kind === 'failed') {
          unavailable(botLinkOpenFailureLine(t, nameOf(found.home.computer)))
        } else if (found.kind === 'open') {
          openingOn = found.session.computer
          const { session, opened } = await openBotSessionLink(
            found.session,
            target,
            asked,
            readClients,
            attempt.signal
          )
          const { computer, sessionId, itemId, current } = session
          if (!live || attempt.signal.aborted) {
            return
          }
          if (opened.kind === 'opened' && current()) {
            open({
              hostId: computer.pairedHostId,
              executionHost: computer.executionHost,
              expectedPeerFingerprint: computer.peer,
              worktreeId: opened.target.worktreeId,
              paneKey: chatPaneKey(sessionId),
              ...(itemId ? { botItem: JSON.stringify({ sessionId, itemId }) } : {})
            })
          } else if (opened.kind === 'room' && current()) {
            const { pairedHostId: hostId, executionHost, peer } = computer
            const href = botGroupRouteHref(hostId, opened.groupId, executionHost, opened.threadId)
            router.push(
              workspacePeerHref(href, { hostId, executionHost, expectedPeerFingerprint: peer })
            )
          } else {
            unavailable(
              notOpenedLine(computer, opened.kind === 'failed' ? opened.failure : undefined)
            )
          }
        } else {
          const notice = notFoundNotice({
            t,
            botId: target.botId,
            asked,
            computers,
            isOffline,
            nameOf: (computer) => nameOf(computer)
          })
          if (notice.kind === 'update-needed') {
            updateNeeded(notice.names, notice.pairedHostId)
          } else {
            unavailable(notice.line)
          }
        }
      } catch {
        if (live && !attempt.signal.aborted) {
          unavailable(openingOn ? notOpenedLine(openingOn) : botLinkOpenFailureLine(t, undefined))
        }
      } finally {
        if (live && !attempt.signal.aborted && !handedOff) {
          done()
        }
      }
    })()
    return () => {
      live = false
      stopWatching()
      attempt.abort()
    }
  }, [answers, computers, failed, hosts, link, router, t, target])
  return (
    <NewWorkspaceLoadingDrawer
      visible
      download={null}
      onCancel={() => {
        activeAttempt.current?.abort()
        onDone()
      }}
    />
  )
}
