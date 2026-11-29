import React from 'react';
import './PeoplePanel.css';

/* A list of people as cards: accent header with a count and a date button, then
   one card per person (round photo / initials, name, department · phone, status
   pill). Shared by the Dashboard and the Monthly / Yearly report dashboards. */

export const TONES = {
  red:    { main: '#ef4444', ink: '#b91c1c' },
  orange: { main: '#f97316', ink: '#c2410c' },
  amber:  { main: '#f59e0b', ink: '#92400e' },
  green:  { main: '#22c55e', ink: '#166534' },
  teal:   { main: '#0d9488', ink: '#115e59' },
  blue:   { main: '#3b82f6', ink: '#1d4ed8' },
  purple: { main: '#8b5cf6', ink: '#5b21b6' },
};

// Initials circle colours — picked from the name, so a person keeps the same one.
const FACES = [
  ['#fee2e2', '#991b1b'], ['#ecfccb', '#3f6212'], ['#dbeafe', '#1e40af'], ['#fef3c7', '#92400e'],
  ['#ede9fe', '#5b21b6'], ['#ccfbf1', '#115e59'], ['#fce7f3', '#9d174d'],
];
const faceOf = (name) => FACES[[...String(name || '')].reduce((sum, ch) => sum + ch.codePointAt(0), 0) % FACES.length];
const initialsOf = (name) => {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = [...words[0]][0] || '';
  const last = words.length > 1 ? [...words[words.length - 1]][0] || '' : '';
  return (first + last).toUpperCase();
};

const Icon = ({ children, size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const BuildingIcon = () => (
  <Icon><path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18z" /><path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" /><path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2" /><path d="M10 6h4M10 10h4M10 14h4M10 18h4" /></Icon>
);
const PhoneIcon = () => (
  <Icon><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" /></Icon>
);
const CalendarIcon = () => (
  <Icon><rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" /></Icon>
);

// A card entry from an attendance row (id, fullName, department) plus the staff record.
export const toPerson = (row, staff, extra) => ({
  key: row.id,
  name: row.fullName || staff?.fullName,
  photo: staff?.profilePhoto,
  department: row.department && row.department !== '—' ? row.department : staff?.department,
  phone: staff?.phone,
  ...extra,
});

const PersonCard = ({ person }) => {
  const { name, photo, department, phone, note, aside, status, rank } = person;
  const [faceBg, faceInk] = faceOf(name);
  return (
    <li className="pp-row">
      <div className="pp-face" style={{ background: photo ? '#fff' : faceBg, color: faceInk }}>
        {photo ? <img src={photo} alt="" loading="lazy" /> : initialsOf(name)}
        {rank != null && <span className="pp-rank">{rank}</span>}
      </div>
      <div className="pp-who">
        <div className="pp-name" title={name}>{name}</div>
        <div className="pp-meta">
          <span className="pp-item"><BuildingIcon /><span>{department || '—'}</span></span>
          {phone && (
            <>
              <span className="pp-sep">·</span>
              <span className="pp-item"><PhoneIcon /><span>{phone}</span></span>
            </>
          )}
        </div>
        {note && <div className="pp-note">{note}</div>}
      </div>
      {(aside || status) && (
        <div className="pp-end">
          {aside && <span className="pp-aside">{aside}</span>}
          {status && <span className="pp-pill">{status}</span>}
        </div>
      )}
    </li>
  );
};

/**
 * people: [{ key, name, photo, department, phone, note, aside, status, rank }]
 *   note is a line under the department; aside sits just left of the status label.
 * dateLabel + onDateClick: the button at the right of the header (omit onDateClick for a plain label).
 * dateControl: your own element there instead (the Dashboard's date picker).
 * columns: lay the cards side by side when the panel is wide.
 */
export default function PeoplePanel({ title, tone = 'orange', people, count, dateLabel, onDateClick, dateControl, emptyText, columns = false, style }) {
  const { main, ink } = TONES[tone] || TONES.orange;
  const DateTag = onDateClick ? 'button' : 'span';
  return (
    <section className="pp-card" style={{ '--pp': main, '--pp-ink': ink, '--pp-soft': `${main}14`, '--pp-ring': `${main}40`, ...style }}>
      <header className="pp-head">
        <h3 className="pp-title">{title}</h3>
        <span className="pp-count">{count ?? people.length}</span>
        {dateControl}
        {!dateControl && dateLabel && (
          <DateTag className="pp-date" {...(onDateClick ? { type: 'button', onClick: onDateClick } : {})}>
            <CalendarIcon />{dateLabel}
          </DateTag>
        )}
      </header>
      {people.length === 0
        ? <div className="pp-empty">{emptyText || '—'}</div>
        : (
          <ul className={`pp-list${columns ? ' pp-columns' : ''}`}>
            {people.map(p => <PersonCard key={p.key} person={p} />)}
          </ul>
        )}
    </section>
  );
}
