'use client';

import React, { useEffect, useRef } from 'react';

type DialogClosedBy = 'any' | 'closerequest' | 'none';

export type ModalProps = {
  open: boolean;
  onClose: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  preventDismiss?: boolean;
  panelClassName?: string;
  children?: React.ReactNode;
};

/**
 * Reusable accessible modal built on the native HTML `<dialog>` element opened
 * via `showModal()`. Native top-layer rendering provides inert background
 * containment, focus trapping, focus return, and Escape handling.
 */
export function Modal({
  open,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  preventDismiss = false,
  panelClassName = 'w-full max-w-2xl rounded-2xl border border-zinc-200 bg-white p-6 text-zinc-950 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50',
  children,
}: ModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;

    const opener = document.activeElement;
    if (!dialog.open) dialog.showModal();

    // Most callers unmount the dialog on dismissal. Native close alone cannot
    // restore focus once React has removed the dialog from the document.
    return () => {
      const active = document.activeElement;
      if (opener instanceof HTMLElement && opener.isConnected &&
          (active === document.body || dialog.contains(active))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const closedBy: DialogClosedBy = preventDismiss ? 'none' : 'any';
  const dialogExtraAttrs: Record<string, string> = { closedby: closedBy };

  function isPointerOutsideDialog(event: React.PointerEvent<HTMLDialogElement>): boolean {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDialogElement>) {
    if (preventDismiss) {
      pressedOutsideRef.current = false;
      return;
    }
    // Fallback for browsers without native `closedby` (e.g. Safari)
    if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
      return;
    }
    pressedOutsideRef.current = isPointerOutsideDialog(event);
  }

  function handlePointerUp(event: React.PointerEvent<HTMLDialogElement>) {
    if (preventDismiss) {
      pressedOutsideRef.current = false;
      return;
    }
    if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
      return;
    }
    const shouldClose = pressedOutsideRef.current && isPointerOutsideDialog(event);
    pressedOutsideRef.current = false;
    if (shouldClose) {
      dialogRef.current?.close();
    }
  }

  function handleCancel(event: React.SyntheticEvent<HTMLDialogElement>) {
    if (preventDismiss) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    onClose();
  }

  function handleClose() {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.returnValue = '';
    }
    if (!preventDismiss) {
      onClose();
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onCancel={handleCancel}
      onClose={handleClose}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      {...dialogExtraAttrs}
      className={`m-auto max-h-[92vh] max-w-[calc(100vw-2rem)] overflow-visible bg-transparent p-0 open:flex open:flex-col ${panelClassName}`}
    >
      {children}
    </dialog>
  );
}
