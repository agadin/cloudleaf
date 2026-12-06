/**
 * Chat panel styles, injected once as a <style> element (the module owns no stylesheet entry).
 * Uses Overleaf's themed tokens (light/dark editor themes) and the accent variables that the
 * Cloudleaf theme overrides (orange); literal fallbacks only apply if a token is missing.
 */
const CSS = `
.cl-ai-chat { container-type: inline-size; position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--bg-primary-themed); color: var(--content-primary-themed); font-size: var(--font-size-02, 14px); }
.cl-ai-chat .rail-panel-header { flex: 0 0 auto; border-bottom: 1px solid var(--border-divider-themed); }
.cl-ai-chat-title { display: inline-flex; align-items: center; gap: 6px; }
.cl-ai-chat-title .material-symbols { color: var(--cl-accent, var(--bg-accent-01, #f38020)); font-size: 20px; }
.cl-ai-chat-scroll { flex: 1 1 auto; overflow-y: auto; overflow-x: hidden; padding: var(--spacing-04, 12px); display: flex; flex-direction: column; gap: var(--spacing-05, 16px); }
.cl-ai-empty { margin: auto 0; text-align: center; color: var(--content-secondary-themed); padding: 0 var(--spacing-04, 12px); }
.cl-ai-empty .material-symbols { font-size: 40px; color: var(--cl-accent, var(--bg-accent-01, #f38020)); }
.cl-ai-empty h5 { color: var(--content-primary-themed); margin: 8px 0 4px; font-size: var(--font-size-03, 16px); }
.cl-ai-suggestions { display: flex; flex-direction: column; gap: 6px; margin-top: 14px; }
.cl-ai-suggestion { text-align: left; border: 1px solid var(--border-divider-themed); background: var(--bg-secondary-themed); color: var(--content-primary-themed); border-radius: var(--border-radius-base, 6px); padding: 6px 10px; font-size: var(--font-size-01, 12px); cursor: pointer; }
.cl-ai-suggestion:hover { border-color: var(--cl-accent, var(--bg-accent-01, #f38020)); }
.cl-ai-msg { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cl-ai-msg-user { align-items: flex-end; }
.cl-ai-bubble { max-width: 100%; min-width: 0; overflow-wrap: anywhere; line-height: 1.5; }
.cl-ai-msg-user .cl-ai-bubble { background: var(--bg-secondary-themed); border: 1px solid var(--border-divider-themed); border-radius: 12px 12px 2px 12px; padding: 6px 10px; white-space: pre-wrap; max-width: 92%; }
.cl-ai-msg-assistant .cl-ai-bubble { width: 100%; }
.cl-ai-meta { font-size: var(--font-size-01, 12px); color: var(--content-secondary-themed); display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.cl-ai-meta-chip { border: 1px solid var(--border-divider-themed); border-radius: 10px; padding: 0 6px; font-size: 11px; }
.cl-ai-thinking { display: inline-flex; align-items: center; gap: 6px; color: var(--content-secondary-themed); font-style: italic; }
.cl-ai-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--cl-accent, var(--bg-accent-01, #f38020)); animation: cl-ai-pulse 1s ease-in-out infinite; }
@keyframes cl-ai-pulse { 0%, 100% { opacity: .25 } 50% { opacity: 1 } }
.cl-ai-md p { margin: 0 0 8px; }
.cl-ai-md p:last-child { margin-bottom: 0; }
.cl-ai-md h1, .cl-ai-md h2, .cl-ai-md h3, .cl-ai-md h4, .cl-ai-md h5, .cl-ai-md h6 { font-size: var(--font-size-03, 15px); font-weight: 600; margin: 10px 0 6px; color: var(--content-primary-themed); }
.cl-ai-md ul, .cl-ai-md ol { margin: 0 0 8px; padding-left: 20px; }
.cl-ai-md li { margin: 2px 0; }
.cl-ai-md blockquote { border-left: 3px solid var(--border-divider-themed); margin: 0 0 8px; padding: 2px 10px; color: var(--content-secondary-themed); }
.cl-ai-md hr { border: 0; border-top: 1px solid var(--border-divider-themed); margin: 10px 0; }
.cl-ai-md code, .cl-ai-math { font-family: var(--font-monospace, monospace); font-size: 0.9em; background: var(--bg-secondary-themed); border-radius: 3px; padding: 0 3px; }
.cl-ai-math { font-style: italic; }
.cl-ai-math-block { display: block; text-align: center; padding: 6px; margin: 0 0 8px; white-space: pre-wrap; }
.cl-ai-md a { color: var(--link-ui-themed); }
.cl-ai-code { border: 1px solid var(--border-divider-themed); border-radius: var(--border-radius-base, 6px); margin: 0 0 8px; overflow: hidden; background: var(--bg-secondary-themed); }
.cl-ai-code-head { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 2px 4px 2px 8px; border-bottom: 1px solid var(--border-divider-themed); font-size: 11px; color: var(--content-secondary-themed); }
.cl-ai-code-head .cl-ai-code-lang { flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-transform: lowercase; }
@container (max-width: 340px) { .cl-ai-code-btn:not(.primary) .cl-ai-btn-label { display: none; } .cl-ai-code-btn { padding: 2px 4px; } }
.cl-ai-code-btn { border: 0; background: transparent; color: var(--content-primary-themed); border-radius: 4px; padding: 2px 6px; font-size: 11px; display: inline-flex; align-items: center; gap: 3px; cursor: pointer; white-space: nowrap; }
.cl-ai-code-btn .material-symbols { font-size: 15px; }
.cl-ai-code-btn:hover:not(:disabled) { background: var(--bg-tertiary-themed); }
.cl-ai-code-btn:disabled { color: var(--content-disabled-themed); cursor: default; }
.cl-ai-code-btn.primary { color: var(--cl-accent-text, var(--content-accent, #c2410c)); font-weight: 600; }
.cl-ai-code pre { margin: 0; padding: 8px; max-height: 320px; overflow: auto; font-family: var(--font-monospace, monospace); font-size: 12px; line-height: 1.45; white-space: pre; color: var(--content-primary-themed); background: transparent; border: 0; }
.cl-ai-tok-cmd { color: var(--cl-ai-tok-cmd, #1f6fb2); }
.cl-ai-tok-comment { color: var(--content-secondary-themed); font-style: italic; }
.cl-ai-tok-brace { color: var(--cl-ai-tok-brace, #a0522d); }
.cl-ai-tok-math { color: var(--cl-ai-tok-math, #8b3fa8); }
/* editor theme: dark by default, [data-theme=light] for light */
.cl-ai-chat { --cl-ai-tok-cmd: #79b8ff; --cl-ai-tok-brace: #f0a868; --cl-ai-tok-math: #d2a8ff; }
[data-theme='light'] .cl-ai-chat { --cl-ai-tok-cmd: #1f6fb2; --cl-ai-tok-brace: #a0522d; --cl-ai-tok-math: #8b3fa8; }
.cl-ai-diff-box { border-top: 1px solid var(--border-divider-themed); padding: 8px; display: flex; flex-direction: column; gap: 6px; background: var(--bg-primary-themed); }
.cl-ai-diff-box .cl-ai-diff-label { font-size: 11px; color: var(--content-secondary-themed); }
.cl-ai-diff-actions { display: flex; gap: 6px; justify-content: flex-end; }
.cl-ai-note { font-size: 12px; padding: 4px 8px; border-radius: 4px; background: var(--bg-secondary-themed); color: var(--content-secondary-themed); }
.cl-ai-note.error { color: var(--content-danger-themed); }
.cl-ai-composer { flex: 0 0 auto; border-top: 1px solid var(--border-divider-themed); padding: 8px var(--spacing-04, 12px) 10px; display: flex; flex-direction: column; gap: 6px; position: relative; background: var(--bg-primary-themed); }
.cl-ai-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.cl-ai-chip { display: inline-flex; align-items: center; gap: 3px; border: 1px solid var(--border-divider-themed); border-radius: 12px; padding: 1px 8px 1px 6px; font-size: 11px; background: transparent; color: var(--content-secondary-themed); cursor: pointer; max-width: 100%; }
.cl-ai-chip .material-symbols { font-size: 14px; }
.cl-ai-chip span.cl-ai-chip-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 160px; }
.cl-ai-chip.on { border-color: var(--cl-accent, var(--bg-accent-01, #f38020)); color: var(--content-primary-themed); background: var(--cl-accent-soft, rgba(243, 128, 32, 0.12)); }
.cl-ai-chip.ref { cursor: default; }
.cl-ai-chip.missing { border-style: dashed; color: var(--content-danger-themed); }
.cl-ai-input-wrap { border: 1px solid var(--border-divider-themed); border-radius: var(--border-radius-base, 6px); background: var(--bg-primary-themed); display: flex; flex-direction: column; }
.cl-ai-input-wrap:focus-within { border-color: var(--cl-accent, var(--bg-accent-01, #f38020)); box-shadow: 0 0 0 2px var(--cl-accent-soft, rgba(243, 128, 32, 0.2)); }
.cl-ai-input { border: 0; outline: 0; resize: none; background: transparent; color: var(--content-primary-themed); padding: 6px 8px; min-height: 40px; max-height: 180px; font: inherit; }
.cl-ai-input::placeholder { color: var(--content-placeholder-themed, var(--content-secondary-themed)); }
.cl-ai-input-foot { display: flex; align-items: center; justify-content: space-between; padding: 0 4px 4px 8px; font-size: 11px; color: var(--content-secondary-themed); }
.cl-ai-send { border: 0; border-radius: 50%; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; background: var(--cl-accent, var(--bg-accent-01, #f38020)); color: var(--cl-on-accent, var(--content-primary-dark, #fff)); cursor: pointer; }
.cl-ai-send:disabled { background: var(--bg-tertiary-themed); color: var(--content-disabled-themed); cursor: default; }
.cl-ai-send .material-symbols { font-size: 18px; }
.cl-ai-mention { position: absolute; left: var(--spacing-04, 12px); right: var(--spacing-04, 12px); bottom: 100%; margin-bottom: -4px; background: var(--bg-primary-themed); border: 1px solid var(--border-divider-themed); border-radius: var(--border-radius-base, 6px); box-shadow: 0 4px 12px rgba(0,0,0,.15); max-height: 200px; overflow-y: auto; z-index: 5; }
.cl-ai-mention button { display: block; width: 100%; text-align: left; border: 0; background: transparent; color: var(--content-primary-themed); padding: 4px 10px; font-size: 12px; font-family: var(--font-monospace, monospace); }
.cl-ai-mention button.active, .cl-ai-mention button:hover { background: var(--bg-secondary-themed); }
.cl-ai-history { flex: 1 1 auto; overflow-y: auto; padding: 6px 0; }
.cl-ai-history-item { display: flex; align-items: center; gap: 4px; padding: 6px 8px 6px 12px; cursor: pointer; border-left: 3px solid transparent; }
.cl-ai-history-item:hover { background: var(--bg-secondary-themed); }
.cl-ai-history-item.active { border-left-color: var(--cl-accent, var(--bg-accent-01, #f38020)); background: var(--bg-secondary-themed); }
.cl-ai-history-item .cl-ai-history-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cl-ai-history-item .cl-ai-history-date { font-size: 11px; color: var(--content-secondary-themed); white-space: nowrap; }
.cl-ai-history-foot { border-top: 1px solid var(--border-divider-themed); padding: 8px 12px; display: flex; justify-content: space-between; align-items: center; }
`

let injected = false
export function ensureChatStyles(): void {
  if (injected || typeof document === 'undefined') return
  injected = true
  const el = document.createElement('style')
  el.id = 'cloudleaf-ai-chat-styles'
  el.textContent = CSS
  document.head.appendChild(el)
}
