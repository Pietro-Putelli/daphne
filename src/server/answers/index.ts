// Answers: conversations, the agent loop that answers their questions, and
// the store behind it. Code outside this folder imports from here, never from
// a file inside it.
export {
  createConversation,
  findConversation,
  finishAgentMessage,
  loadConversationScope,
  startExchange,
  type Conversation,
  type ConversationId,
  type MessageId,
} from "./conversations";
export {
  finishToolCall,
  loadReplayRows,
  loadStepUsage,
  saveStep,
  startToolCalls,
  type ReplayExchange,
  type ReplayStep,
  type ReplayToolCall,
  type StepUsage,
  type ToolCallId,
  type ToolCallStatus,
} from "./steps";
export { formatId, parseFolderId, parseId, type ParsedId } from "./ids";
export {
  answerTools,
  runTool,
  type AnswerTool,
  type ToolContext,
  type ToolResult,
  type ToolSource,
} from "./tools";
export {
  answerQuestion,
  questionError,
  type AnswerEvent,
  type AnswerOutcome,
  type AnswerUsage,
} from "./loop";
export { answerSystemPrompt, maxToolSteps } from "./prompt";
export { estimateRequest, estimateTokens } from "./context";
export { renderMessages } from "./replay";
export {
  citeDirective,
  parseCitedRefs,
  refAt,
  refCount,
  refsFor,
} from "./citations";
export {
  allocatedRefCount,
  citationLine,
  loadCitations,
  loadCitedAnswers,
  type Citation,
  type CitedAnswer,
} from "./sources";
