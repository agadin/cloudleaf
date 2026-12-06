import Notification from '@/shared/components/notification'

/** Overleaf-styled inline notice used in the AI modals (rate limits, errors, explanations). */
export default function AiNotice({ type, content }: { type: 'info' | 'warning' | 'error' | 'success'; content: React.ReactNode }) {
  return <Notification type={type} content={content} />
}
