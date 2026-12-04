import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { Dialog, DialogPanel, DialogTitle, Description } from '@headlessui/react'

// Forms live in modals, always. An inline form pushes the page around as it
// opens and closes, which loses the reader's place, and it competes with the
// content it sits inside instead of taking the one decision being made. The
// same goes for a confirmation: a decision gets the screen to itself.
//
// Built on Headless UI's Dialog, which owns the behaviour this used to do by
// hand: focus moves into the dialog and is put back on close, Tab stays
// inside (so nobody types into a page they cannot see behind a destructive
// confirmation), Escape and a click on the scrim close it, the page behind
// does not scroll and is hidden from a screen reader. The look is unchanged
// and still comes from the .modal classes in theme.css.
//
// Where focus lands is ours, not the library's. Headless UI puts it on the
// dialog itself unless a control asks for it, which would leave every form
// one Tab away from its first field. So on open it goes to the first field,
// as it always has here. In a confirmation, where the footer is the only
// thing with buttons, that is Cancel, which is the safe place to be when the
// other button removes something.

export function Modal({
  title,
  description,
  onClose,
  children,
  footer,
}: {
  title: string
  description?: ReactNode
  onClose: () => void
  children?: ReactNode
  footer?: ReactNode
  // Accepted and ignored: Headless UI labels the dialog from DialogTitle.
  labelledBy?: string
}) {
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // After the library has done its own focusing, so this is what sticks.
    const frame = requestAnimationFrame(() => {
      panel.current
        ?.querySelector<HTMLElement>(
          'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]):not([data-autofocus="false"])',
        )
        ?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <Dialog open onClose={onClose} className="modal-scrim">
      <DialogPanel className="modal" ref={panel}>
        <div className="modal-head">
          <DialogTitle as="h2" className="modal-title">
            {title}
          </DialogTitle>
          {description !== undefined && (
            <Description as="p" className="modal-desc">
              {description}
            </Description>
          )}
        </div>
        {children !== undefined && <div className="modal-body">{children}</div>}
        {footer !== undefined && <div className="modal-foot">{footer}</div>}
      </DialogPanel>
    </Dialog>
  )
}
