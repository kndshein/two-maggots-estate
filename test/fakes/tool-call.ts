import { addAbout, type ToolAbout, type ToolCall } from '../../src/core/engines/types';

/** A tool call that keeps what the tool noted, as the engine does for tool_end. */
export function toolCall(toolUseId?: string): ToolCall & { ids: ToolAbout } {
  const ids: ToolAbout = {};
  return { ids, about: (add) => addAbout(ids, add), ...(toolUseId ? { toolUseId } : {}) };
}
