import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A']);

function elementContains(container: HTMLElement | null, target: Node | null): boolean {
  if (!container || !target) return false;
  if (typeof container.contains === 'function') return container.contains(target);
  let cur: Node | null = target;
  while (cur) {
    if (cur === container) return true;
    cur = cur.parentNode;
  }
  return false;
}

function findFirstFocusable(root: HTMLElement): HTMLElement | null {
  const stack: Element[] = root.children ? Array.from(root.children) : [];
  while (stack.length > 0) {
    const el = stack.shift()!;
    if (el instanceof HTMLElement) {
      const disabled = (el as HTMLButtonElement).disabled === true || el.hasAttribute?.('disabled');
      const tabIdx = el.getAttribute?.('tabindex') ?? null;
      if (!disabled && (FOCUSABLE_TAGS.has(el.tagName) || (tabIdx !== null && tabIdx !== '-1'))) {
        return el;
      }
    }
    if (el.children && el.children.length > 0) {
      stack.unshift(...Array.from(el.children));
    }
  }
  return null;
}

/**
 * Moves keyboard focus into a modal dialog when it opens and returns focus
 * to the previously focused element when it closes.
 *
 * Captures `document.activeElement` during render on the closed -> open
 * transition so it still sees the trigger element even when a child inside
 * the dialog uses `autoFocus` (which runs during commit before effects).
 */
export function useDialogFocus(
  isOpen: boolean,
  dialogRef: RefObject<HTMLElement | null>
): void {
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  if (isOpen && !wasOpenRef.current && returnFocusRef.current === null) {
    const active =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const container = dialogRef.current;
    if (active && !elementContains(container, active)) {
      returnFocusRef.current = active;
    }
  }

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const active =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const container = dialogRef.current;
      if (container && (!active || !elementContains(container, active))) {
        const target = findFirstFocusable(container) ?? container;
        target.focus?.();
      }
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      const prev = returnFocusRef.current;
      returnFocusRef.current = null;
      if (prev && prev.isConnected !== false) {
        prev.focus?.();
      }
    }
  }, [isOpen, dialogRef]);

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const prev = returnFocusRef.current;
        returnFocusRef.current = null;
        if (prev && prev.isConnected !== false) {
          prev.focus?.();
        }
      }
    };
  }, []);
}
