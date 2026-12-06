/** "AI edit" button in the editor floating selection menu (module key: editorFloatingMenuActions). */
import { FC, useCallback } from 'react'
import MaterialIcon from '@/shared/components/material-icon'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import { openAiCommand } from '../extension'

const AiFloatingMenuAction: FC = () => {
  const onClick = useCallback(() => openAiCommand(), [])
  return (
    <OLTooltip id="editor-floating-menu-cloudleaf-ai" description="AI edit (⌘/Ctrl+K)" overlayProps={{ placement: 'right' }}>
      <button className="editor-floating-menu-button" onClick={onClick} aria-label="AI edit">
        <MaterialIcon type="auto_awesome" />
      </button>
    </OLTooltip>
  )
}

export default AiFloatingMenuAction
