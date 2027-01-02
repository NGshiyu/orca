import type {
  AgentSessionCommandAdmission,
  StructuredAgentSessionAdapter
} from '../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import {
  agentSessionFailureFact,
  providerDiagnosticOf
} from '#shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '#shared/agent-session/failures/agent-session-failure-words'
import { StructuredAgentSessionInputNotAdmitted } from '../../native-chat/agent-session-wire/delivery/structured-agent-session-input-admission'
import { isAgentSessionOptionRejectedError } from '../../native-chat/agent-session-wire/options/structured-agent-session-option-error'
import { acpAgentName } from '../session/acp-structured-agent-definitions'
import type { AcpStructuredChild } from '../session/children/acp-structured-child'
import type { AcpStructuredSession } from '../session/acp-structured-session-contract'
import { acpControlsSettled, type AcpOptionWriteBound } from '../options/acp-session-option-write'
import { prepareAcpMessageOptions } from './acp-message-execution-options'
import { withAcpModelFallback } from './acp-model-command'
import { assertAcpConfirmedModel } from './acp-model-confirmation'
import { rejectedAcpDispatch } from './acp-dispatch-rejection'

export async function compactAcpSession(
  session: AcpStructuredSession,
  input: Parameters<NonNullable<StructuredAgentSessionAdapter['compact']>>[0],
  setOption: StructuredAgentSessionAdapter['setOption'],
  sessions: ReadonlyMap<string, AcpStructuredChild>,
  bound: AcpOptionWriteBound
): Promise<AgentSessionCommandAdmission> {
  await acpControlsSettled(session)
  const isCurrent = () =>
    sessions.get(input.sessionId) === session &&
    session.journalClosed === null &&
    !session.closeRequested &&
    session.failureClose === null &&
    !session.connection.closed &&
    !session.connection.exited
  if (!isCurrent()) {
    return rejectedAcpDispatch(session)
  }
  const guardCompact = (): void => {
    if (!isCurrent()) {
      throw new StructuredAgentSessionInputNotAdmitted(rejectedAcpDispatch(session))
    }
    if (
      session.spec.dialect.compactCommandIsOptional &&
      session.options.readCommands()?.some(({ name }) => name === 'compact') === false
    ) {
      throw new StructuredAgentSessionInputNotAdmitted({
        state: 'rejected',
        ...agentSessionFailureWords(agentSessionFailureFact('commandUnavailable'), {
          surface: 'rejection',
          agentName: acpAgentName(session.spec.agent)
        })
      })
    }
  }
  try {
    // The agent compacts on the model it has; a pick made since the last message isn't there yet.
    const modelOnly = input.executionOptions?.model
      ? { model: input.executionOptions.model }
      : undefined
    return await withAcpModelFallback(session, bound, async (fallback) => {
      const prepared = await prepareAcpMessageOptions(
        session,
        modelOnly,
        (key, value) => setOption({ sessionId: input.sessionId, fence: input.fence, key, value }),
        isCurrent,
        undefined,
        fallback.command
      )
      if (!prepared.applied || !isCurrent()) {
        return rejectedAcpDispatch(session)
      }
      await acpControlsSettled(session)
      if (!isCurrent()) {
        return rejectedAcpDispatch(session)
      }
      // A Stop during the hidden model command withdraws the compaction, as it does a message.
      const admit = fallback.admitting(() => {
        guardCompact()
        assertAcpConfirmedModel(session, prepared.confirmedModel)
      })
      return session.turns.compact(input.command, admit)
    })
  } catch (error) {
    if (error instanceof StructuredAgentSessionInputNotAdmitted && error.outcome) {
      return error.outcome
    }
    if (!isAgentSessionOptionRejectedError(error)) {
      throw error
    }
    return {
      state: 'rejected',
      ...agentSessionFailureWords(
        error.rejection ??
          agentSessionFailureFact('providerRejected', { detail: providerDiagnosticOf(error) }),
        { surface: 'rejection', agentName: acpAgentName(session.spec.agent) }
      )
    }
  }
}
