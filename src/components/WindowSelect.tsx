import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { CheckOutlined, CloseOutlined, DownOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Input, Popover, Typography } from 'antd';
import { useWindowPages } from './use-window-pages';
import type { WindowPage } from './use-window-pages';
import './WindowSelect.css';

type Value = string | number;
type Props<T, V extends Value> = {
  read: (offset: number, limit: number, search: string) => Promise<WindowPage<T>>;
  getValue: (row: T) => V;
  getLabel: (row: T) => string;
  getDisabled?: (row: T) => boolean;
  selectedLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  allowClear?: boolean;
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
  search?: string;
  emptyText?: string;
} & ({
  mode?: 'single';
  value?: V | null;
  onChange: (value: V | undefined, row?: T) => void;
} | {
  mode: 'multiple';
  value: readonly V[];
  onChange: (values: V[], row?: T) => void;
});

const rowHeight = 34;
const rows = 7;

/** 已选值由调用方保存。选项独立分页，搜索、跳转和卸载离屏行均不修改选择。 */
export default function WindowSelect<T, V extends Value>(props: Props<T, V>) {
  const { read, getLabel, getValue, getDisabled, disabled, placeholder = '请选择', search = '' } = props;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState('');
  const [remembered, setRemembered] = useState<{ value: V; label: string }>();
  const [active, setActive] = useState(-1);
  const list = useRef<HTMLDivElement>(null);
  const inputId = useId();
  const listId = useId();
  const query = filter.trim() || search.trim();
  const pending = draft !== filter;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setFilter(draft), 160);
    return () => window.clearTimeout(timer);
  }, [draft, pending]);
  const readPage = useCallback((offset: number, limit: number) => read(offset, limit, query), [query, read]);
  const enabled = open && !disabled;
  const page = useWindowPages({ enabled, read: readPage, initialSize: rows });
  const { show } = page;
  useEffect(() => {
    if (!enabled) return;
    if (list.current) list.current.scrollTop = 0;
    show(0, rows - 1);
  }, [enabled, show]);
  const values = useMemo(() => new Set<V>(props.mode === 'multiple' ? props.value
    : props.value == null ? [] : [props.value]), [props.mode, props.value]);
  const label = props.selectedLabel || (props.mode === 'multiple'
    ? (props.value.length ? props.value.length + ' 个已选' : '')
    : props.value == null ? '' : remembered?.value === props.value ? remembered.label : String(props.value));
  const changeOpen = (next: boolean) => {
    setOpen(next);
    setActive(-1);
    setDraft('');
    setFilter('');
  };
  const select = (row: T) => {
    if (!enabled || pending || page.error || getDisabled?.(row)) return;
    const value = getValue(row);
    if (props.mode === 'multiple') {
      props.onChange(values.has(value) ? props.value.filter(item => item !== value) : [...props.value, value], row);
    } else {
      setRemembered({ value, label: getLabel(row) });
      props.onChange(value, row);
      changeOpen(false);
    }
  };
  const move = (delta: number) => {
    if (!list.current || !page.total) return;
    const index = Math.max(0, Math.min(page.total - 1, active + delta));
    setActive(index);
    const top = index * rowHeight;
    const node = list.current;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top + rowHeight > node.scrollTop + node.clientHeight) node.scrollTop = top + rowHeight - node.clientHeight;
  };
  // Popover 缺少标题和内容时不会触发展开回调。始终提供内容节点，分页请求仍由 enabled 控制。
  const content = <div className="dsp-window-options">
    <Input id={inputId} prefix={<SearchOutlined />} allowClear autoFocus aria-label="搜索候选项"
      aria-controls={listId} aria-activedescendant={active >= 0 ? listId + '-' + active : undefined}
      placeholder={search || '搜索'} value={draft} onChange={event => { setDraft(event.target.value); setActive(-1); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') { event.stopPropagation(); changeOpen(false); }
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          move(event.key === 'ArrowDown' ? 1 : -1);
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          const row = page.items.get(active);
          if (row !== undefined) select(row);
        }
      }} />
    {page.error && <div role="alert"><Typography.Text type="danger">{page.error}</Typography.Text>
      <Button type="link" size="small" onClick={page.retry}>重试</Button></div>}
    <div id={listId} role="listbox" ref={list} aria-label={props['aria-label'] ?? placeholder}
      aria-multiselectable={props.mode === 'multiple'} aria-busy={pending || page.loading}
      className="dsp-window-options-body" style={{ maxHeight: rows * rowHeight }}
      onScroll={event => {
        const first = Math.floor(event.currentTarget.scrollTop / rowHeight);
        show(first, Math.ceil((event.currentTarget.scrollTop + event.currentTarget.clientHeight) / rowHeight) - 1);
      }}>
      {page.total > 0 && <div style={{ height: rowHeight * page.total, position: 'relative' }}>
        {[...page.items].sort(([a], [b]) => a - b).map(([index, row]) => {
          const selected = values.has(getValue(row));
          const text = getLabel(row);
          return <button type="button" role="option" key={index} id={listId + '-' + index}
            aria-selected={selected} className={active === index ? 'is-active' : undefined}
            style={{ top: rowHeight * index, height: rowHeight }} title={text}
            disabled={pending || !!page.error || getDisabled?.(row)}
            onMouseDown={event => event.preventDefault()} onClick={() => select(row)}>
            <span>{text}</span>{selected && <CheckOutlined />}
          </button>;
        })}
      </div>}
    </div>
    {!page.error && <Typography.Text type="secondary">{pending || page.loading ? '正在查询…'
      : page.total ? '共 ' + page.total + ' 项' : props.emptyText || '没有匹配项'}</Typography.Text>}
  </div>;

  return <div className={['dsp-window-select', props.className].filter(Boolean).join(' ')} style={props.style}>
    <Popover open={enabled} onOpenChange={changeOpen} placement="bottomLeft" trigger="click"
      content={content} destroyOnHidden arrow={false}>
      <Button disabled={disabled} role="combobox" aria-expanded={enabled} aria-haspopup="listbox" aria-controls={listId}
        aria-label={props['aria-label'] ?? placeholder} title={label || placeholder}>
        <span className="dsp-window-label">{label || placeholder}</span><DownOutlined />
      </Button>
    </Popover>
    {props.allowClear && values.size > 0 && <Button type="text" icon={<CloseOutlined />} aria-label="清空选择"
      disabled={disabled} onClick={() => {
        if (props.mode === 'multiple') props.onChange([]);
        else props.onChange(undefined);
      }} />}
  </div>;
}
