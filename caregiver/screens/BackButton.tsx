import { useBack } from './back'
import { BUTTON } from './sizes'

/** A way back on the screen, which the phone's own Back presses too (review of #331). */
export default function BackButton({
  onClick,
  disabled = false,
  className = '',
  children = 'Back',
}: {
  onClick: () => void
  disabled?: boolean
  className?: string
  children?: string
}): React.JSX.Element {
  useBack(disabled ? null : onClick)
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={`${className} ${BUTTON}`}>
      {children}
    </button>
  )
}
