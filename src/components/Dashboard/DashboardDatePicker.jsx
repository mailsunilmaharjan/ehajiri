import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSettings } from '../../context/SettingsContext.jsx';
import { useLanguage } from '../../context/LanguageContext.jsx';
import useDateFormat from '../../hooks/useDateFormat.js';
import {
  adToBS, bsToAD, getBSDays, getNepalTodayISO, toNepaliDigits, BS_MONTHS_NP,
} from '../../utils/dateUtils.js';
import './DashboardDatePicker.css';

/* The Dashboard's "Today" button: opens a month calendar and picks the day the
   Dashboard shows. The calendar follows Settings > Default Date Calendar —
   Nepali (BS) or English (AD) — with the other calendar's day in the corner. */

const AD_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS_NP = ['आइत', 'सोम', 'मंगल', 'बुध', 'बिही', 'शुक्र', 'शनि'];
const PANEL_W = 312;

const toISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromISO = (iso) => { const [y, m, d] = String(iso).split('-').map(Number); return new Date(y, m - 1, d); };

export default function DashboardDatePicker({ value, onChange, className = '' }) {
  const { settings } = useSettings();
  const { language } = useLanguage();
  const L = (np, en) => (language === 'np' ? np : en);
  const fd = useDateFormat();
  const nepali = settings.defaultCalendar === 'np';
  const num = (n) => (nepali && settings.nepaliDigits ? toNepaliDigits(n) : String(n));

  const today = getNepalTodayISO();
  const selected = value || today;

  // year / month (1-12) of an AD date in the calendar being shown
  const monthOf = (iso) => {
    const d = fromISO(iso);
    if (nepali) { const bs = adToBS(d); if (bs) return { year: bs.year, month: bs.month }; }
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  };

  const [open, setOpen] = useState(false);
  const [view, setView] = useState(() => monthOf(selected));
  const [pos, setPos] = useState(null);
  const buttonRef = useRef(null);
  const panelRef = useRef(null);

  const toggle = () => {
    if (!open) { setView(monthOf(selected)); setPos(null); }
    setOpen(o => !o);
  };

  // Right edge under the button; above it when there is no room below.
  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !panelRef.current) return;
    const b = buttonRef.current.getBoundingClientRect();
    const h = panelRef.current.offsetHeight;
    const left = Math.max(8, Math.min(b.right - PANEL_W, window.innerWidth - PANEL_W - 8));
    let top = b.bottom + 6;
    if (top + h > window.innerHeight - 8) top = b.top - h - 6 >= 8 ? b.top - h - 6 : Math.max(8, window.innerHeight - h - 8);
    setPos({ left, top });
  }, [open, view.year, view.month]);

  useEffect(() => {
    if (!open) return undefined;
    const inside = (t) => buttonRef.current?.contains(t) || panelRef.current?.contains(t);
    const onDown = (e) => { if (!inside(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); buttonRef.current?.focus(); } };
    const onScroll = (e) => { if (!panelRef.current?.contains(e.target)) setOpen(false); };
    const onResize = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const dateOf = (day) => (nepali ? bsToAD(view.year, view.month, day) : new Date(view.year, view.month - 1, day));
  const daysInMonth = nepali ? (getBSDays(view.year, view.month) || 30) : new Date(view.year, view.month, 0).getDate();
  const firstWeekday = dateOf(1)?.getDay() || 0;
  const thisMonth = monthOf(today);
  const atLatest = view.year > thisMonth.year || (view.year === thisMonth.year && view.month >= thisMonth.month);
  const years = Array.from({ length: 12 }, (_, i) => thisMonth.year - 10 + i).filter(y => y <= thisMonth.year);
  const months = nepali ? BS_MONTHS_NP : AD_MONTHS;

  // A month after the current one has no attendance yet, so it can't be opened.
  const show = (year, month) => {
    const late = year > thisMonth.year || (year === thisMonth.year && month > thisMonth.month);
    setView(late ? thisMonth : { year, month });
  };
  const step = (by) => {
    const m = view.month + by;
    show(view.year + (m < 1 ? -1 : m > 12 ? 1 : 0), ((m + 11) % 12) + 1);
  };
  const pick = (iso) => {
    setOpen(false);
    onChange?.(iso === today ? '' : iso);
  };

  const holidayOn = (iso) => (settings.publicHolidays || []).find(h => h.startDate && iso >= h.startDate && iso <= (h.endDate || h.startDate));
  const weekends = settings.defaultWeekends || [];

  // The same selected day written in the other calendar, for the panel's header.
  const selectedDate = fromISO(selected);
  const selectedBS = adToBS(selectedDate);
  const adText = selectedDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const bsText = selectedBS ? `${num(selectedBS.day)} ${BS_MONTHS_NP[selectedBS.month - 1]} ${num(selectedBS.year)}` : '';
  const weekday = (nepali ? WEEKDAYS_NP : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'])[selectedDate.getDay()];

  return (
    <>
      <button type="button" ref={buttonRef} className={`ddp-btn ${selected !== today ? 'ddp-btn-past' : ''} ${className}`}
        aria-haspopup="dialog" aria-expanded={open} title={L('मिति छान्नुहोस्', 'Choose a date')} onClick={toggle}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
        {selected === today ? L('आज', 'Today') : fd(selected)}
      </button>

      {open && createPortal(
        <div ref={panelRef} className="ddp" role="dialog" aria-label={L('पात्रो', 'Calendar')}
          style={{ width: PANEL_W, left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}>
          <div className="ddp-top">
            <div className="ddp-weekday">{weekday}</div>
            <div className="ddp-main">{nepali ? bsText : adText}</div>
            <div className="ddp-other">{nepali ? adText : bsText}</div>
          </div>

          <div className="ddp-nav">
            <button type="button" className="ddp-arrow" onClick={() => step(-1)} aria-label={L('अघिल्लो महिना', 'Previous month')}>‹</button>
            <select value={view.month} onChange={e => show(view.year, Number(e.target.value))} aria-label={L('महिना', 'Month')}>
              {months.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
            </select>
            <select value={view.year} onChange={e => show(Number(e.target.value), view.month)} aria-label={L('वर्ष', 'Year')}>
              {(years.includes(view.year) ? years : [view.year, ...years]).map(y => <option key={y} value={y}>{num(y)}</option>)}
            </select>
            <button type="button" className="ddp-arrow" onClick={() => step(1)} disabled={atLatest} aria-label={L('अर्को महिना', 'Next month')}>›</button>
          </div>

          <div className="ddp-grid ddp-week">
            {(nepali ? WEEKDAYS_NP : WEEKDAYS).map((d, i) => <span key={d} className={weekends.includes(WEEKDAYS[i]) ? 'ddp-off' : ''}>{d}</span>)}
          </div>
          <div className="ddp-grid">
            {Array.from({ length: firstWeekday }, (_, i) => <span key={`b${i}`} />)}
            {Array.from({ length: daysInMonth }, (_, i) => {
              const day = i + 1;
              const date = dateOf(day);
              const iso = toISO(date);
              const holiday = holidayOn(iso);
              const other = nepali ? date.getDate() : adToBS(date)?.day;
              const classes = ['ddp-day',
                weekends.includes(WEEKDAYS[date.getDay()]) && 'ddp-off',
                holiday && 'ddp-holiday',
                iso === today && 'ddp-today',
                iso === selected && 'ddp-selected'].filter(Boolean).join(' ');
              return (
                <button type="button" key={iso} className={classes} disabled={iso > today} data-date={iso}
                  title={holiday ? holiday.name : undefined} aria-pressed={iso === selected} onClick={() => pick(iso)}>
                  <b>{num(day)}</b>
                  <small>{other}</small>
                </button>
              );
            })}
          </div>

          <div className="ddp-foot">
            <span className="ddp-key"><i className="ddp-dot" />{L('सार्वजनिक बिदा', 'Public holiday')}</span>
            <button type="button" className="ddp-go" onClick={() => pick(today)}>{L('आज', 'Today')}</button>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
