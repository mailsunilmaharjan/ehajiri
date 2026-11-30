import React, { useState, useRef, useEffect, forwardRef, useImperativeHandle } from 'react';
import { createPortal } from 'react-dom';
import Avatar from './Avatar.jsx';
import { matchesStaffSearch } from '../../utils/staffSearch.js';

/**
 * Searchable select with optional multi-select + checkboxes.
 * Portal-based dropdown — always above overflow:hidden / modals.
 * Keyboard: ArrowDown/ArrowUp to highlight, Enter to select, Escape to close.
 *
 * Props:
 *   value        — string (single) | string[] (multiple)
 *   onChange     — (value) => void
 *   options      — [{ value, label, sub?, right?, photo? }] — `right` (JSX) is
 *                  shown at the right end of the open row; `photo` (a data-URL or
 *                  null) only matters when showAvatar is true; `sub` (e.g.
 *                  "Staff ID - Post") renders as a small gray line under the
 *                  label in the open dropdown rows when present.
 *   multiple     — bool (default false) — enables checkbox multi-select
 *   placeholder  — string
 *   renderOption — optional (option) => JSX, for a richer open-dropdown row
 *                  (e.g. a bold name plus a smaller secondary line). `label`
 *                  is still what's shown in the closed trigger and what
 *                  search filters against — this only replaces the row
 *                  content while the dropdown is open. Takes priority over
 *                  showAvatar's own default row rendering.
 *   showAvatar   — bool (default false) — when options represent staff,
 *                  shows each person's small profile-photo circle (falling
 *                  back to an initial) next to their name, both in the
 *                  closed trigger and the open rows.
 *   autoOpen     — bool (default false) — opens the dropdown itself on
 *                  mount, e.g. a picker that's the obvious first thing to
 *                  fill in a freshly-opened modal (see StaffDropdown's own
 *                  autoOpen for the same pattern).
 *   openUp       — bool (default false) — always render the dropdown above
 *                  the trigger instead of the usual "flip up only if the
 *                  browser viewport is short on room below" heuristic. For
 *                  a field known to sit at the bottom of a tall, centered
 *                  modal — there the viewport itself may have plenty of
 *                  room below the trigger (the empty backdrop past the
 *                  modal's own edge), so the normal check never flips,
 *                  leaving the dropdown to render past the visible modal
 *                  card.
 *   className, style, disabled
 */
/* Focus the tabbable element `step` positions away from `el`, searching the
   enclosing modal (or the whole document when not inside one). */
const TABBABLE = 'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
const focusNeighbour = (el, step) => {
  if (!el) return;
  const scope = el.closest('.modal') || document;
  const list = Array.from(scope.querySelectorAll(TABBABLE))
    .filter(n => n.tabIndex >= 0 && n.offsetParent !== null);
  const idx = list.indexOf(el);
  const next = idx >= 0 ? list[idx + step] : null;
  (next || el).focus();
};

const SearchableSelect = forwardRef(({
  value       = '',
  onChange,
  options     = [],
  multiple    = false,
  placeholder = '— Select —',
  className   = 'form-control',
  style       = {},
  disabled    = false,
  renderOption = null,
  showAvatar   = false,
  autoOpen     = false,
  openUp       = false,
}, ref) => {
  const [open,   setOpen]   = useState(false);
  const [search, setSearch] = useState('');
  const [rect,   setRect]   = useState(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef(null);
  const searchRef  = useRef(null);
  const dropRef    = useRef(null);
  const itemRefs   = useRef([]);

  // Lets a parent (e.g. a keyboard-shortcut handler) focus this control
  // imperatively — value/onChange alone gives no DOM node to focus.
  useImperativeHandle(ref, () => ({ focus: () => triggerRef.current?.focus() }));

  /* normalise value to array for multi mode */
  const selectedArr = multiple
    ? (Array.isArray(value) ? value : value ? [value] : [])
    : [];
  const isSelected = (v) => multiple
    ? selectedArr.includes(String(v))
    : String(value) === String(v);

  const selectedOptions = options.filter(o => isSelected(o.value));
  const displayLabel = multiple
    ? (selectedOptions.length === 0
        ? placeholder
        : selectedOptions.length === 1
          ? selectedOptions[0].label
          : `${selectedOptions.length} selected`)
    : (options.find(o => String(o.value) === String(value))?.label || placeholder);

  const filtered = options.filter(o =>
    matchesStaffSearch(search, o.label, o.value)
  );
  itemRefs.current = [];

  const AVATAR_STACK_MAX = 4;

  /* close — and by default return focus to the trigger so Tab/Shift+Tab
     continues to the next field instead of resetting to document.body
     (which happens once the portal holding the focused search input unmounts) */
  const closeDrop = (refocus = true) => {
    setOpen(false);
    setSearch('');
    setActiveIndex(-1);
    if (refocus) triggerRef.current?.focus();
  };

  /* open: measure trigger position */
  const openDrop = () => {
    if (disabled || !triggerRef.current) return;
    if (open) { closeDrop(false); return; }
    const r = triggerRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    const dropH = Math.min(280, filtered.length * 38 + 68);
    const above = openUp || (spaceBelow < dropH + 8 && r.top > dropH + 8);
    setRect({ left: r.left, top: above ? r.top - dropH - 4 : r.bottom + 4, width: r.width, above });
    const idx = filtered.findIndex(o => isSelected(o.value));
    setActiveIndex(idx >= 0 ? idx : (filtered.length ? 0 : -1));
    setOpen(true);
  };

  // Modals slide into place via a 0.2s CSS animation (see .modal in
  // index.css) — measuring the trigger's position before that settles
  // anchors the portaled dropdown to a still-animating (too-low) rect,
  // leaving a visible gap once the modal finishes sliding up into its
  // resting position. Deferring past the animation fixes it for every
  // autoOpen consumer, not just ones inside a freshly-opened modal.
  useEffect(() => {
    if (!autoOpen) return;
    const t = setTimeout(openDrop, 220);
    return () => clearTimeout(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* close on outside click / scroll (but NOT when scrolling inside the dropdown) */
  useEffect(() => {
    if (!open) return;
    const close = (e) => {
      if (triggerRef.current?.contains(e.target) || dropRef.current?.contains(e.target)) return;
      setOpen(false); setSearch(''); setActiveIndex(-1);
    };
    const scroll = (e) => {
      if (dropRef.current?.contains(e.target)) return;
      setOpen(false); setSearch(''); setActiveIndex(-1);
    };
    document.addEventListener('mousedown', close);
    window.addEventListener('scroll', scroll, true);
    return () => { document.removeEventListener('mousedown', close); window.removeEventListener('scroll', scroll, true); };
  }, [open]);

  useEffect(() => { if (open) setTimeout(() => searchRef.current?.focus(), 20); }, [open]);

  /* keep the highlighted option scrolled into view while navigating with arrow keys */
  useEffect(() => {
    if (open && activeIndex >= 0) itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  /* re-anchor the highlight to the first match whenever the search text changes */
  useEffect(() => { setActiveIndex(filtered.length ? 0 : -1); }, [search]);

  /* selection logic */
  const handleSelect = (optValue, refocus = true) => {
    if (multiple) {
      const arr = selectedArr.includes(String(optValue))
        ? selectedArr.filter(v => v !== String(optValue))
        : [...selectedArr, String(optValue)];
      onChange(arr);
      /* stay open for multi */
    } else {
      onChange(optValue);
      closeDrop(refocus);
    }
  };

  const clearAll = (e) => { e.stopPropagation(); onChange(multiple ? [] : ''); };

  /* keyboard navigation — handled on the wrapping div so it also catches keys
     typed inside the portaled search input (React bubbles synthetic events
     along the component tree, not the DOM tree, so this still works) */
  const handleKeyDown = (e) => {
    if (e.key === 'Escape') { if (open) { e.preventDefault(); e.stopPropagation(); closeDrop(); } return; }   // only the list closes, not the form

    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openDrop();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex(i => (filtered.length ? (i + 1) % filtered.length : -1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex(i => (filtered.length ? (i - 1 + filtered.length) % filtered.length : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeIndex >= 0 && filtered[activeIndex]) handleSelect(filtered[activeIndex].value);
    } else if (e.key === 'Tab') {
      // Focus is in the portaled search input at the end of <body>, so the
      // browser's own Tab would jump out of the modal/page. Step to the
      // field next to (or before, on Shift+Tab) the trigger instead.
      e.preventDefault();
      closeDrop(false);
      focusNeighbour(triggerRef.current, e.shiftKey ? -1 : 1);
    }
  };

  return (
    <div style={{ position: 'relative', ...style }} onKeyDown={handleKeyDown}>

      {/* Trigger */}
      <button ref={triggerRef} type="button" disabled={disabled} className={className}
        onClick={openDrop}
        style={{
          width: '100%', textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          background: disabled ? '#f3f4f6' : '#fff',
          color: (multiple ? selectedArr.length > 0 : value) ? '#1f2937' : '#9ca3af',
          fontSize: 13, fontFamily: 'inherit', padding: '6px 10px',
          borderWidth: 1, borderStyle: 'solid', borderColor: open ? '#1a56db' : '#d1d5db',
          borderRadius: 6, outline: 'none', boxSizing: 'border-box',
          boxShadow: open ? '0 0 0 2px rgba(26,86,219,.1)' : 'none',
        }}>
        {showAvatar && selectedOptions.length > 0 ? (
          <div style={{ display:'flex', alignItems:'center', flex:1, overflow:'hidden' }}>
            {multiple ? selectedOptions.slice(0, AVATAR_STACK_MAX).map((o, i) => (
              <span key={o.value} style={{ display:'flex', alignItems:'center', flexShrink:0,
                marginRight: i < Math.min(selectedOptions.length, AVATAR_STACK_MAX) - 1 ? 10 : 0 }}>
                <Avatar photo={o.photo} name={o.label} size={20} style={{ marginRight:5 }} />
                <span style={{ whiteSpace:'nowrap' }}>
                  {selectedOptions.length > 1 ? o.label.split(' ')[0] : o.label}
                  {i < Math.min(selectedOptions.length, AVATAR_STACK_MAX) - 1 ? ',' : ''}
                </span>
              </span>
            )) : (
              <span style={{ display:'flex', alignItems:'center', overflow:'hidden' }}>
                <Avatar photo={selectedOptions[0].photo} name={selectedOptions[0].label} size={20} style={{ marginRight:6, flexShrink:0 }} />
                <span style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{displayLabel}</span>
              </span>
            )}
            {multiple && selectedOptions.length > AVATAR_STACK_MAX && (
              <span style={{ marginLeft:8, fontSize:11, color:'#6b7280', flexShrink:0 }}>
                +{selectedOptions.length - AVATAR_STACK_MAX} more
              </span>
            )}
          </div>
        ) : (
          <span style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', flex:1 }}>
            {displayLabel}
          </span>
        )}
        <div style={{ display:'flex', alignItems:'center', gap:4, flexShrink:0, marginLeft:6 }}>
          {/* clear button */}
          {(multiple ? selectedArr.length > 0 : value) && (
            <span onMouseDown={clearAll} style={{ color:'#9ca3af', fontSize:14, lineHeight:1, cursor:'pointer',
              padding:'0 2px', borderRadius:3 }}
              onMouseEnter={e => e.currentTarget.style.color='#ef4444'}
              onMouseLeave={e => e.currentTarget.style.color='#9ca3af'}>×</span>
          )}
          {multiple && selectedArr.length > 0 && (
            <span style={{ background:'#1a56db', color:'#fff', borderRadius:10, fontSize:10, fontWeight:700,
              padding:'1px 6px', minWidth:18, textAlign:'center' }}>
              {selectedArr.length}
            </span>
          )}
          <svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14"
            style={{ color:'#9ca3af', transform: open ? 'rotate(180deg)' : 'none', transition:'transform .15s' }}>
            <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd"/>
          </svg>
        </div>
      </button>

      {/* Portal dropdown */}
      {open && rect && createPortal(
        <div ref={dropRef} data-dd-open="" style={{
          position: 'fixed', zIndex: 99999,
          top: rect.top, left: rect.left, width: rect.width,
          background: '#fff', border: '1.5px solid var(--ui-dd-border, #1a56db)', borderRadius: 'var(--ui-dd-radius, 8px)',
          boxShadow: 'var(--ui-dd-shadow, 0 8px 28px rgba(0,0,0,.18))',
          maxHeight: 280, display: 'flex', flexDirection: 'column',
        }}>
          {/* search */}
          <div style={{ padding:6, borderBottom:'1px solid #eef2f7', flexShrink:0, background:'#fff', borderRadius:'var(--ui-dd-radius, 8px) var(--ui-dd-radius, 8px) 0 0' }}>
            <div style={{ display:'flex', alignItems:'center', gap:5, background:'#f8fafc',
              border:'1px solid #e2e8f0', borderRadius:5, padding:'4px 7px' }}>
              <svg viewBox="0 0 20 20" fill="currentColor" width="12" height="12" style={{ color:'#9ca3af', flexShrink:0 }}>
                <path fillRule="evenodd" d="M8 4a4 4 0 100 8 4 4 0 000-8zM2 8a6 6 0 1110.89 3.476l4.817 4.817a1 1 0 01-1.414 1.414l-4.816-4.816A6 6 0 012 8z" clipRule="evenodd"/>
              </svg>
              <input ref={searchRef} type="text" value={search} onChange={e => setSearch(e.target.value)}
                placeholder="Search..." style={{ border:'none', outline:'none', background:'transparent',
                  fontSize:13, color:'#1f2937', flex:1, width:'auto', minWidth:0, fontFamily:'inherit' }} />
              {search && <button type="button" onMouseDown={e => { e.preventDefault(); setSearch(''); }}
                style={{ background:'none', border:'none', cursor:'pointer', color:'#9ca3af', fontSize:15, padding:'0 10px', alignSelf:'center' }}>×</button>}
            </div>
          </div>

          {/* options */}
          <div style={{ overflowY:'auto', flex:1 }} onWheel={e => e.stopPropagation()}>
            {filtered.length === 0
              ? <div style={{ padding:'10px 12px', fontSize:12, color:'#9ca3af', textAlign:'center' }}>No results found</div>
              : filtered.map((opt, i) => {
                  const active      = isSelected(opt.value);
                  const highlighted = i === activeIndex;
                  const stripeBg    = i % 2 === 0 ? '#fff' : 'var(--ui-dd-stripe, #fafafa)';
                  return (
                    <div className="dd-row" key={opt.value}
                      ref={el => itemRefs.current[i] = el}
                      onMouseEnter={() => setActiveIndex(i)}
                      onMouseDown={e => { e.preventDefault(); handleSelect(opt.value); }}
                      style={{
                        padding: 'var(--ui-dd-row-pad, 6px 10px)', fontSize: 'var(--ui-dd-font, 13px)', cursor:'pointer',
                        display:'flex', alignItems:'center', gap:8,
                        background: highlighted ? 'var(--ui-dd-hover-bg, #eff6ff)' : (active ? 'var(--ui-dd-current-bg, #f8fafc)' : stripeBg),
                        color:      active ? 'var(--ui-dd-current-text, #1a56db)' : '#1f2937',
                        borderLeft: active ? '3px solid var(--ui-dd-current-bar, #1a56db)' : (highlighted ? '3px solid var(--ui-dd-hover-bar, #93c5fd)' : '3px solid transparent'),
                        borderBottom: '1px solid var(--ui-dd-line, #eef0f3)',
                      }}>
                      {/* checkbox for multiple mode */}
                      {multiple && (
                        <span style={{
                          width:15, height:15, borderRadius:3, flexShrink:0,
                          border: `2px solid ${active ? '#1a56db' : '#d1d5db'}`,
                          background: active ? '#1a56db' : '#fff',
                          display:'flex', alignItems:'center', justifyContent:'center',
                        }}>
                          {active && (
                            <svg viewBox="0 0 12 12" fill="none" width="9" height="9">
                              <path d="M2 6l3 3 5-5" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                            </svg>
                          )}
                        </span>
                      )}
                      {renderOption ? (
                        <span style={{ flex: 1, minWidth: 0 }}>{renderOption(opt)}</span>
                      ) : (
                        <>
                          {showAvatar && <Avatar photo={opt.photo} name={opt.label} size={26} style={{ flexShrink:0 }} />}
                          <span style={{ display:'flex', flexDirection:'column', minWidth:0 }}>
                            <span style={{ fontWeight: active ? 600 : 400 }}>{opt.label}</span>
                            {opt.sub && (
                              <span style={{ fontSize:10.5, color:'#9ca3af', fontWeight:400 }}>{opt.sub}</span>
                            )}
                          </span>
                          {opt.right && (
                            <span style={{ marginLeft:'auto', paddingLeft:8, flexShrink:0, textAlign:'right' }}>{opt.right}</span>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
            }
          </div>

          {/* multi footer */}
          {multiple && (
            <div style={{ padding:'6px 10px', borderTop:'1px solid #f1f5f9', display:'flex',
              justifyContent:'space-between', alignItems:'center', flexShrink:0, background:'#fafafa' }}>
              <span style={{ fontSize:11, color:'#6b7280' }}>{selectedArr.length} selected</span>
              <button type="button" onMouseDown={e => { e.preventDefault(); closeDrop(); }}
                style={{ padding:'3px 12px', background:'#1a56db', color:'#fff', border:'none',
                  borderRadius:5, fontSize:12, fontWeight:600, cursor:'pointer' }}>Done</button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
});

export default SearchableSelect;
