import { useEffect, useRef, type ReactNode } from "react";

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Open dialogs, innermost last: only that one answers the keyboard. */
const open: object[] = [];

type Props = {
  labelledBy: string;
  onClose: () => void;
  /** What had focus before, so it gets it back. */
  returnFocus?: HTMLElement | null;
  /** `alertdialog` for a question that needs an answer. */
  role?: "dialog" | "alertdialog";
  className?: string;
  /**
   * True while every control inside may be disabled (a request is pending). Focus then rests on the
   * dialog itself, so it is never left on a control that stopped being focusable or behind the dialog.
   */
  holdFocus?: boolean;
  children: ReactNode;
};

/**
 * An accessible modal: it takes focus (the control marked `data-autofocus`, else the first one),
 * keeps Tab inside, closes on Escape or a click outside, locks page scroll and hands focus back.
 */
export function Dialog({ labelledBy, onClose, returnFocus, role = "dialog", className = "modal", holdFocus = false, children }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const previous = document.body.style.overflow;
    const opener = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const me = {};
    open.push(me);
    document.body.style.overflow = "hidden";
    const start = panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current?.querySelector<HTMLElement>(FOCUSABLE);
    start?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (open.at(-1) !== me) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close.current();
      } else if (event.key === "Tab" && panel.current) {
        const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
        if (!items.length) {
          // Nothing inside can take focus (a request is pending): Tab in either direction stays on the dialog.
          event.preventDefault();
          panel.current.focus();
          return;
        }
        const first = items[0]!;
        const last = items.at(-1)!;
        if (!panel.current.contains(document.activeElement) || (event.shiftKey && document.activeElement === first)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      open.splice(open.indexOf(me), 1);
      document.body.style.overflow = previous;
      if (opener?.isConnected) opener.focus();
    };
  }, [returnFocus]);

  // When the control that had focus is disabled, focus would fall to the page behind: it is kept on the dialog.
  useEffect(() => {
    const here = panel.current;
    if (!holdFocus || !here) return;
    const at = document.activeElement;
    if (!(at instanceof HTMLElement) || !here.contains(at) || at.matches(":disabled") || at === here) here.focus();
  }, [holdFocus]);

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={panel} className={className} role={role} aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
