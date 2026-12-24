import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../lib/utils';

const FOCUSABLE = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusableIn(root: HTMLElement): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        el => !el.closest('[hidden], .hidden') && el.getAttribute('aria-hidden') !== 'true',
    );
}

interface DialogProps {
    onClose: () => void;
    /** id of the element that names the dialog (usually its <h2>). */
    labelledBy: string;
    describedBy?: string;
    children: ReactNode;
    /** Classes for the dialog panel. */
    className?: string;
    /** Classes for the full-screen container that centers the panel. */
    containerClassName?: string;
    backdropClassName?: string;
    /** Keys that close the dialog. Defaults to Escape. */
    closeKeys?: string[];
}

const DEFAULT_CLOSE_KEYS = ['Escape'];

/**
 * Accessible modal dialog: role="dialog" + aria-modal, focus moved inside on
 * open and trapped there (Tab / Shift+Tab wrap), Escape and backdrop click
 * close it, and focus returns to the element that opened it. Key presses do
 * not leak to page-level shortcut handlers while it is open.
 */
export function Dialog({
    onClose,
    labelledBy,
    describedBy,
    children,
    className,
    containerClassName,
    backdropClassName,
    closeKeys = DEFAULT_CLOSE_KEYS,
}: DialogProps) {
    const panelRef = useRef<HTMLDivElement>(null);
    const onCloseRef = useRef(onClose);
    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    useEffect(() => {
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const panel = panelRef.current;
        if (panel && !panel.contains(document.activeElement)) {
            (focusableIn(panel)[0] ?? panel).focus();
        }
        return () => {
            if (opener?.isConnected) opener.focus();
        };
    }, []);

    const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        // Page shortcuts (arrow keys, Escape...) must not act behind the dialog.
        e.stopPropagation();

        const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
        if (closeKeys.includes(e.key) && (e.key === 'Escape' || !typing)) {
            e.preventDefault();
            onCloseRef.current();
            return;
        }
        if (e.key !== 'Tab' || !panelRef.current) return;

        const items = focusableIn(panelRef.current);
        if (items.length === 0) {
            e.preventDefault();
            return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === panelRef.current)) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
        }
    };

    return (
        <div
            className={cn('fixed inset-0 z-50 flex items-center justify-center p-4', containerClassName)}
            onKeyDown={handleKeyDown}
        >
            <div
                className={cn('absolute inset-0 bg-black/60 backdrop-blur-sm', backdropClassName)}
                onClick={() => onCloseRef.current()}
                aria-hidden="true"
                data-testid="dialog-backdrop"
            />
            <div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={labelledBy}
                aria-describedby={describedBy}
                tabIndex={-1}
                className={cn('relative z-10 outline-none', className)}
            >
                {children}
            </div>
        </div>
    );
}

export default Dialog;
