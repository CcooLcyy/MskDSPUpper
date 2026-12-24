import { Children, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Popover } from 'antd';
import { MoreOutlined } from '@ant-design/icons';
import { observeInlineSize } from './observe-size';
import './responsive-actions.css';

interface ResponsiveActionsProps {
  children: ReactNode;
  label?: string;
  size?: 'small' | 'middle';
  breakpoint?: number;
}

// 只收纳普通次要命令。表单、确认层以及持有草稿的组件始终由原页面挂载。
export default function ResponsiveActions({
  children, label = '更多', size = 'small', breakpoint = 680,
}: ResponsiveActionsProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const panelId = useId();
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState(false);
  const visible = Children.toArray(children).length > 0;

  useLayoutEffect(() => {
    const parent = anchor.current?.parentElement;
    if (!parent) return;
    // 观察稳定的外框，避免按钮收起后改变自身宽度，反复跨过断点。
    const region = parent.closest<HTMLElement>(
      '.dsp-action-region, .resizable-split-pane, .ant-modal-body, .ant-drawer-body, .ant-layout-content',
    ) ?? parent;
    return observeInlineSize(region, width => {
      const next = width < breakpoint;
      if (next === compact) return;
      const focus = document.activeElement;
      // 收纳时保留键盘入口，展开时尽量回到弹层内原先选中的命令。
      if (focus && (anchor.current?.contains(focus) || panel.current?.contains(focus))) {
        const buttons = panel.current?.querySelectorAll('button');
        pendingFocus.current = buttons && focus instanceof HTMLButtonElement
          ? Math.max(0, Array.from(buttons).indexOf(focus)) : 0;
      }
      setOpen(false);
      setCompact(next);
    });
  }, [breakpoint, compact, visible]);

  useLayoutEffect(() => {
    const index = pendingFocus.current;
    if (index === null) return;
    pendingFocus.current = null;
    const buttons = anchor.current?.querySelectorAll('button');
    if (!buttons) return;
    const button = buttons[index];
    const target = button && !button.disabled ? button : Array.from(buttons).find(item => !item.disabled);
    target?.focus({ preventScroll: true });
  }, [compact]);

  const close = () => {
    setOpen(false);
    anchor.current?.querySelector('button')?.focus();
  };

  if (!visible) return null;
  return (
    <span ref={anchor} className="dsp-secondary-actions">
      {compact ? (
        <Popover
          trigger="click"
          placement="bottomRight"
          open={open}
          onOpenChange={setOpen}
          destroyOnHidden
          afterOpenChange={shown => {
            if (shown) panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
          }}
          content={
            <div
              id={panelId}
              ref={panel}
              role="group"
              aria-label={label}
              className="dsp-more-actions"
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  close();
                }
              }}
              onBlur={event => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)
                  && !anchor.current?.contains(event.relatedTarget)) setOpen(false);
              }}
              onClick={event => {
                const button = (event.target as Element).closest('button');
                if (!button || button.disabled || button.classList.contains('ant-btn-loading')) return;
                if (event.currentTarget.contains(document.activeElement)) close();
                else setOpen(false);
              }}
            >
              {children}
            </div>
          }
        >
          <Button
            icon={<MoreOutlined />} size={size} aria-expanded={open} aria-controls={open ? panelId : undefined}
            onKeyDown={event => {
              if (event.key === 'Escape' && open) {
                event.stopPropagation();
                close();
              }
            }}
          >
            {label}
          </Button>
        </Popover>
      ) : children}
    </span>
  );
}
