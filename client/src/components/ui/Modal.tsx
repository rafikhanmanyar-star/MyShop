
import React, { ReactNode, useEffect, useId, useState } from 'react';
import {useReportBackdrop} from './useReportBackdrop';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../../hooks/useFocusTrap';

/**
 * Modal / Dialog — focus is trapped inside, moved in on open (or to `initialFocusRef`) and returned
 * to the opener on close; Esc closes. Also exported as `Dialog`.
 */

/** Open dialogs, innermost last: Esc closes only the top one (a picker's create dialog over a form). */
const openStack: symbol[] = [];

interface ModalProps {
  /** Only for read-only report viewers. Forms keep their original dismissal rules. */
  reportView?: boolean;
  isOpen: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl' | 'full';
  disableScroll?: boolean;
  fullScreen?: boolean; // Optional full-screen mode for mobile
  maxContentHeight?: number; // Optional max content height in pixels
  className?: string; // Optional custom classes
  hideHeader?: boolean; // Optional to hide the default header
  hideClose?: boolean; // Optional to hide the close button
  /** Element to focus when the dialog opens (defaults to the first focusable element). */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
}

const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  children,
  size = 'md',
  disableScroll = false,
  fullScreen = false,
  maxContentHeight,
  className,
  hideHeader = false,
  hideClose = false,
  initialFocusRef,
  reportView = false,
}) => {
  const backdrop = useReportBackdrop(() => {
    if (openStack[openStack.length - 1] === stackTokenRef.current) onClose();
  });
  const [mounted, setMounted] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [mouseDownTarget, setMouseDownTarget] = useState<EventTarget | null>(null);
  const [mouseDownPosition, setMouseDownPosition] = useState<{ x: number; y: number } | null>(null);
  const modalContentRef = React.useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(modalContentRef, isOpen && mounted, initialFocusRef);

  useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, []);

  const stackTokenRef = React.useRef<symbol | null>(null);
  useEffect(() => {
    if (!isOpen) return;
    const token = Symbol('modal');
    stackTokenRef.current = token;
    openStack.push(token);
    return () => {
      const i = openStack.indexOf(token);
      if (i >= 0) openStack.splice(i, 1);
      stackTokenRef.current = null;
    };
  }, [isOpen]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        const top = openStack[openStack.length - 1];
        if (top && top !== stackTokenRef.current) return;
        onClose();
      }
    };

    const handleMouseUp = () => {
      // Reset drag state on mouseup anywhere
      // This handles cases where mouse is released outside the modal
      setIsDragging(false);
      setMouseDownTarget(null);
      setMouseDownPosition(null);
    };

    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('mouseup', handleMouseUp);
      document.body.style.overflow = 'hidden';
    } else if (openStack.length === 0) {
      document.body.style.overflow = 'unset';
    }

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('mouseup', handleMouseUp);
      if (openStack.length === 0) document.body.style.overflow = 'unset';
      // Reset state when modal closes
      setIsDragging(false);
      setMouseDownTarget(null);
      setMouseDownPosition(null);
    };
  }, [isOpen, onClose]);

  if (!isOpen || !mounted) return null;

  // Dynamic size classes that adapt to viewport (using CSS classes only)
  const sizeClasses = (() => {
    if (fullScreen) {
      return 'w-full h-full max-w-full max-h-full rounded-none sm:rounded-xl';
    }

    const baseSizes = {
      sm: 'w-full mx-4 sm:max-w-[520px] sm:mx-0',
      md: 'w-full mx-4 sm:max-w-2xl sm:mx-0',
      lg: 'w-full mx-4 sm:max-w-4xl sm:mx-0',
      xl: 'w-full mx-4 sm:max-w-6xl sm:mx-0',
      full: 'w-full mx-2 sm:max-w-[95vw] sm:mx-0'
    };

    return baseSizes[size as keyof typeof baseSizes] || baseSizes.md;
  })();

  // Dynamic max-height calculation based on viewport (using CSS classes)
  const maxHeightClass = (() => {
    if (fullScreen) {
      return 'max-h-screen';
    }

    if (maxContentHeight) {
      return '';
    }

    // Use CSS classes for responsive max-height
    // Mobile: calc(100vh - 2rem), Tablet: calc(100vh - 3rem), Desktop: calc(100vh - 4rem)
    return 'max-h-[calc(100vh-2rem)] sm:max-h-[calc(100vh-3rem)] md:max-h-[calc(100vh-4rem)]';
  })();

  const maxHeightStyle: React.CSSProperties = maxContentHeight
    ? { maxHeight: `${maxContentHeight}px` }
    : {};

  // Responsive padding classes (CSS-only) - optimized for forms and content
  // prototype v11 .theme-modern .dlg: 22 px × 24 px
  const paddingClasses = hideHeader ? 'px-4 py-4 sm:px-6 sm:py-[22px]' : 'px-4 pb-4 sm:px-6 sm:pb-[22px]';

  // Container alignment - bottom sheet on mobile, centered on desktop (CSS-only)
  const containerClasses = fullScreen
    ? 'items-stretch justify-stretch sm:items-center sm:justify-center'
    : 'items-end sm:items-center justify-center';

  // Modal positioning (CSS-only) - smooth transitions between mobile/desktop
  const modalPositionClasses = fullScreen
    ? 'rounded-none sm:rounded-xl'
    : 'rounded-t-2xl sm:rounded-xl';

  const handleBackdropMouseDown = (e: React.MouseEvent) => {
    // Track where the mouse was pressed down
    if (e.target === e.currentTarget) {
      setMouseDownTarget(e.target);
      setIsDragging(false);
      setMouseDownPosition({ x: e.clientX, y: e.clientY });
    } else {
      // Mouse down was inside modal content - don't close on backdrop click
      setMouseDownTarget(null);
      setMouseDownPosition(null);
    }
  };

  const handleBackdropMouseMove = (e: React.MouseEvent) => {
    // If mouse moves significantly after mousedown, it's a drag operation
    if (mouseDownPosition) {
      const deltaX = Math.abs(e.clientX - mouseDownPosition.x);
      const deltaY = Math.abs(e.clientY - mouseDownPosition.y);
      // If mouse moved more than 5 pixels, consider it a drag
      if (deltaX > 5 || deltaY > 5) {
        setIsDragging(true);
      }
    }
  };

  const handleBackdropClick = (e: React.MouseEvent) => {
    // Only close if:
    // 1. Click was on the backdrop (not modal content)
    // 2. Mouse down was also on the backdrop (not inside modal content)
    // 3. It wasn't a drag operation (user didn't move mouse significantly)
    if (
      e.target === e.currentTarget &&
      mouseDownTarget === e.currentTarget &&
      !isDragging
    ) {
      onClose();
    }
    // Reset drag state
    setIsDragging(false);
    setMouseDownTarget(null);
    setMouseDownPosition(null);
  };

  return createPortal(
    <div
      className={`fixed inset-0 bg-[var(--scrim)] z-[9999] flex ${containerClasses} p-0 sm:p-4 animate-fade-in-fast`}
      {...(reportView ? backdrop : {onMouseDown: handleBackdropMouseDown, onMouseMove: handleBackdropMouseMove, onClick: handleBackdropClick})}
      onWheel={reportView ? e=>{if(e.target===e.currentTarget)e.stopPropagation()} : undefined}
      style={reportView ? {overscrollBehavior:'contain',overflow:'hidden'} : undefined}
    >
      <div
        ref={modalContentRef}
        data-pos-modal="true"
        className={`bg-surface-1 text-fg ${modalPositionClasses} shadow-soft ${sizeClasses} ${maxHeightClass} flex flex-col overflow-hidden mx-auto sm:mx-0 border border-border ${className || ''}`}
        style={maxHeightStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hideHeader ? undefined : titleId}
        aria-label={hideHeader && typeof title === 'string' ? title : undefined}
      >
        {!hideHeader && (
          <div className="flex flex-shrink-0 items-start justify-between gap-3 px-4 pb-2.5 pt-4 sm:px-6 sm:pt-[22px]">
            <div id={titleId} className="min-w-0 flex-grow text-lg font-bold text-fg [overflow:visible]">{title}</div>
            {!hideClose && (
              <button
                type="button"
                onClick={onClose}
                className="-mr-2 -mt-1 flex size-8 flex-shrink-0 items-center justify-center rounded-sm text-fg-subtle transition-colors hover:bg-surface-3 hover:text-fg max-sm:size-11"
                aria-label="Close"
              >
                <span aria-hidden className="text-xl leading-none">&times;</span>
              </button>
            )}
          </div>
        )}
        <div
          className={`flex-grow min-h-0 ${disableScroll ? 'overflow-hidden flex flex-col' : 'overflow-y-auto scroll-smooth overscroll-contain'} ${!disableScroll ? paddingClasses : ''} ${!disableScroll ? 'pb-[calc(var(--safe-area-bottom,0px)+0.75rem)] sm:pb-[calc(var(--safe-area-bottom,0px)+1rem)] md:pb-[calc(var(--safe-area-bottom,0px)+1.5rem)]' : ''}`}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
};

export default Modal;
export { Modal as Dialog };
