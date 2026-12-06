/**
 * Rail tab for the AI chat panel (module key: railEntries → appended after Overleaf's own tabs
 * in features/ide-react/components/rail/rail.tsx; no Overleaf file is patched).
 */
import type { RailElement } from '@/features/ide-react/util/rail-types'
import type { RailTabKey } from '@/features/ide-react/context/rail-context'
import AiChatPanel from './ai-chat-panel'

export const AI_CHAT_RAIL_KEY = 'cloudleaf-ai-chat' as RailTabKey

const entry: RailElement = {
  key: AI_CHAT_RAIL_KEY,
  icon: 'smart_toy',
  title: 'AI assistant',
  component: <AiChatPanel />,
}

export default entry
