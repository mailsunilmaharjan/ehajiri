import React, { useState, useEffect, useMemo } from 'react';
import ExcelJS from 'exceljs';
import { useLanguage } from '../../context/LanguageContext.jsx';
import { useSettings } from '../../context/SettingsContext.jsx';
import { useData } from '../../context/DataContext.jsx';
import api from '../../api/client.js';
import useDateFormat from '../../hooks/useDateFormat.js';
import DataGrid from '../DataGrid/DataGrid.jsx';
import Avatar from '../Common/Avatar.jsx';
import HoverCard from '../Common/HoverCard.jsx';
import SearchableCheckSelect from '../Common/SearchableCheckSelect.jsx';
import NepaliDatePicker from '../Common/NepaliDatePicker.jsx';
import EnglishDatePicker from '../Common/EnglishDatePicker.jsx';
import {
  adToBS, bsToAD, getBSDays, BS_MONTHS_NP, BS_MONTHS_EN, getNepalNow, getNepalTodayISO,
  getCurrentFiscalYear, reportBsYears, reportAdYears,
} from '../../utils/dateUtils.js';
import { buildPrintDoc, openPrintWindow, downloadBlob } from '../../utils/printHelper.js';

const MONTHS_EN = ['January','February','March','April','May','June',
                   'July','August','September','October','November','December'];
const MAX_DAYS = 92;

const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hhmm = (mins) => (mins == null ? '' : `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`);
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));

/* Where a punch came from. */
const SOURCES = {
  device  : { icon:'📟', label:'Device',          color:'#1d4ed8', bg:'#eff6ff' },
  computer: { icon:'💻', label:'Online Computer', color:'#6d28d9', bg:'#f5f3ff' },
  mobile  : { icon:'📱', label:'Mobile',          color:'#047857', bg:'#ecfdf5' },
  online  : { icon:'🌐', label:'Online',          color:'#0369a1', bg:'#f0f9ff' },
  manual  : { icon:'✍️', label:'Manual',          color:'#92400e', bg:'#fffbeb' },
};
/* How the person verified on a device. */
const METHODS = {
  finger: { icon:'👆', label:'Finger' },
  face  : { icon:'🙂', label:'Face' },
  card  : { icon:'💳', label:'Card' },
  pin   : { icon:'🔢', label:'PIN' },
  palm  : { icon:'✋', label:'Palm' },
  combo : { icon:'🔐', label:'Combined' },
};
/* A device punch shows its method; the others show the source itself. */
const badgeOf = (p) => (p.source === 'device'
  ? METHODS[p.method] || { icon:'📟', label:'Not reported' }
  : SOURCES[p.source] || SOURCES.online);
const sourceText = (r) => [...new Set(r.punches.map(p => (SOURCES[p.source] || SOURCES.online).label))].join(', ');

const Dash = () => <span style={{ color:'#d1d5db' }}>—</span>;
const FieldLabel = ({ children }) => <span style={{ fontSize:13, fontWeight:600, color:'#4b5563' }}>{children}</span>;
const selectStyle = (width) => ({ width, height:36, fontSize:13 });

const MultipleRawLogsReport = () => {
  const { language } = useLanguage();
  const { settings } = useSettings();
  const { getEmployeeById } = useData();
  const fd = useDateFormat();
  const L = (np, en) => (language === 'np' ? np : en);

  const now     = getNepalNow();
  const today   = getNepalTodayISO();
  const todayBS = adToBS(today);

  const [period,   setPeriod]   = useState('month');   // day | month | range
  const [useNP,    setUseNP]    = useState(settings.defaultCalendar === 'np');
  const [year,     setYear]     = useState(() => (settings.defaultCalendar === 'np' ? todayBS?.year  : null) || now.getFullYear());
  const [month,    setMonth]    = useState(() => (settings.defaultCalendar === 'np' ? todayBS?.month : null) || now.getMonth() + 1);
  const [day,      setDay]      = useState(today);
  const [from,     setFrom]     = useState(today);
  const [to,       setTo]       = useState(today);
  const [branch,   setBranch]   = useState('');
  const [device,   setDevice]   = useState('');
  const [logMode,  setLogMode]  = useState('all');     // all | multi | single
  const [data,     setData]     = useState(null);
  const [loading,  setLoading]  = useState(false);
  const [error,    setError]    = useState('');
  const [reload,   setReload]   = useState(0);

  const switchCalendar = (np) => {
    setUseNP(np);
    setYear((np ? todayBS?.year : null) || now.getFullYear());
    setMonth((np ? todayBS?.month : null) || now.getMonth() + 1);
  };

  /* AD start / end of the selected period */
  const range = useMemo(() => {
    if (period === 'day')   return { start: day, end: day };
    if (period === 'range') return { start: from, end: to };
    if (useNP) {
      const s = bsToAD(year, month, 1);
      const e = bsToAD(year, month, getBSDays(year, month));
      return s && e ? { start: isoDate(s), end: isoDate(e) } : { start:'', end:'' };
    }
    return { start: `${year}-${pad(month)}-01`, end: `${year}-${pad(month)}-${pad(new Date(year, month, 0).getDate())}` };
  }, [period, useNP, year, month, day, from, to]);

  const rangeDays = range.start && range.end
    ? Math.round((new Date(range.end) - new Date(range.start)) / 86400000) + 1 : 0;
  const rangeOk = rangeDays >= 1 && rangeDays <= MAX_DAYS;

  useEffect(() => {
    if (!rangeOk) { setData(null); setLoading(false); return undefined; }
    let stale = false;                 // a slower, older request must not overwrite a newer one
    setLoading(true); setError('');
    api.get(`/attendance/raw-logs?from=${range.start}&to=${range.end}`)
      .then(r => { if (!stale) setData(r); })
      .catch(e => { if (!stale) { setData(null); setError(e.message); } })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [range.start, range.end, rangeOk, reload]);

  const allRows = data?.rows || [];

  /* Filter options. A selection stays listed even when the new period has no logs for it. */
  const branchOptions = useMemo(() => {
    const names = new Set((data?.rows || []).map(r => r.branch).filter(Boolean));
    if (branch) names.add(branch);
    return [...names].sort().map(b => ({ value:b, label:b }));
  }, [data, branch]);
  const deviceOptions = (data?.devices || []).map(d => ({ value:d.key, label:d.name }));
  const deviceName = deviceOptions.find(d => d.value === device)?.label || '';

  const shortOf = (list, name) => (settings[list] || []).find(x => x.name === name)?.shortName || name || '';

  const filtered = allRows.filter(r =>
    (!branch || r.branch === branch) && (!device || r.deviceKey === device));
  const rows = filtered
    .filter(r => logMode === 'all' || (logMode === 'multi' ? r.punches.length > 1 : r.punches.length === 1))
    .map(r => ({
      ...r,
      postShort   : shortOf('posts', r.post),
      deptShort   : shortOf('departments', r.department),
      branchShort : shortOf('branches', r.branch),
      logs        : r.punches.length,
      punchedBy   : sourceText(r),
      methodText  : [...new Set(r.punches.map(p => badgeOf(p).label))].join(', '),
      dateText    : fd(r.date),
      hours       : hhmm(r.minutes),
    }));

  const punchColumns = Math.max(4, ...rows.map(r => r.punches.length));
  const logCount     = rows.reduce((n, r) => n + r.punches.length, 0);
  const staffCount   = new Set(rows.map(r => r.employeeId ?? `p${r.pin}`)).size;

  const timeCell = (v, color) => (v ? <span style={{ color, fontWeight:600 }}>{v}</span> : <Dash />);

  const columns = [
    { field:'device',  header:L('डिभाइसको नाम','Device Name'), sortable:true },
    { field:'punchedBy', header:L('पन्च माध्यम','Punch By'), sortable:true,
      render:(_v, r) => (
        <span style={{ display:'inline-flex', gap:4, flexWrap:'wrap' }}>
          {[...new Set(r.punches.map(p => p.source))].map(s => {
            const src = SOURCES[s] || SOURCES.online;
            return (
              <span key={s} style={{ background:src.bg, color:src.color, borderRadius:10, padding:'1px 8px', fontSize:11.5, fontWeight:700, whiteSpace:'nowrap' }}>
                {src.icon} {src.label}
              </span>
            );
          })}
        </span>
      ) },
    { field:'staffId', header:L('स्टाफ आईडी','Staff ID'), sortable:true, align:'center' },
    { field:'fullName', header:L('कर्मचारी','Staff'), sortable:true,
      render:(v, r) => (
        <span style={{ display:'flex', alignItems:'center', gap:6, color: r.linked ? '#1f2937' : '#b45309' }}>
          <Avatar photo={r.linked ? getEmployeeById(r.employeeId)?.profilePhoto : undefined} name={v} size={22} />
          {v}
        </span>
      ) },
    { field:'postShort',   header:L('पद','Post'),       sortable:true, render:(v, r) => v ? <span title={r.post}>{v}</span> : <Dash /> },
    { field:'deptShort',   header:L('विभाग','Dept.'),    sortable:true, render:(v, r) => v ? <span title={r.department}>{v}</span> : <Dash /> },
    { field:'branchShort', header:L('शाखा','Branch'),    sortable:true, render:(v, r) => v ? <span title={r.branch}>{v}</span> : <Dash /> },
    // sorts on the AD date, shows the date in the company's calendar/format
    { field:'date',    header:L('मिति','Date'),  sortable:true, render:(_v, r) => r.dateText },
    { field:'timeIn',  header:L('आएको','Time In'),  sortable:true, align:'center', render:v => timeCell(v, '#059669') },
    { field:'timeOut', header:L('गएको','Time Out'), sortable:true, align:'center', render:v => timeCell(v, '#dc2626') },
    { field:'hours',   header:L('घण्टा','Hours'),    sortable:true, align:'center', render:v => v || <Dash /> },
    { field:'logs',    header:L('लग','Logs'),        sortable:true, align:'center' },
    ...Array.from({ length: punchColumns }, (_, i) => ({
      field:`punch${i + 1}`, header:`${L('पन्च','Punch')} ${i + 1}`, sortable:false, align:'center',
      render:(_v, r) => {
        const p = r.punches[i];
        if (!p) return '';
        const by = badgeOf(p);
        const source = SOURCES[p.source] || SOURCES.online;
        return (
          <HoverCard minWidth={190} content={(
            <div>
              <strong>{by.icon} {p.time}</strong>
              <div>Punch by: {source.label}</div>
              <div>Device Name: {p.deviceName}</div>
              {p.source === 'device' && <div>Verified by: {by.label}</div>}
            </div>
          )} trigger={(
            <span style={{ display:'inline-flex', flexDirection:'column', alignItems:'center', lineHeight:1.25, whiteSpace:'nowrap' }}>
              <span style={{ fontFamily:'monospace', fontSize:12.5 }}>{p.time}</span>
              <span style={{ fontSize:10.5, fontWeight:700, color: p.source === 'device' ? '#4b5563' : source.color }}>{by.icon} {by.label}</span>
            </span>
          )} />
        );
      },
    })),
  ];

  /* ── Print / Excel — same columns as the screen ── */
  const periodText = () => {
    if (period === 'month') {
      return useNP ? `${(language === 'np' ? BS_MONTHS_NP : BS_MONTHS_EN)[month - 1]} ${year} BS` : `${MONTHS_EN[month - 1]} ${year}`;
    }
    return period === 'day' ? fd(range.start) : `${fd(range.start)} → ${fd(range.end)}`;
  };
  const reportSub = () => [periodText(), branch && `Branch: ${branch}`, device && `Device: ${deviceName}`,
    logMode !== 'all' && (logMode === 'multi' ? 'Multiple Logs' : 'Single Log')].filter(Boolean).join('  |  ');

  const headers = ['SN','Device Name','Punch By','Staff ID','Staff','Post','Dept.','Branch','Date','Time In','Time Out','Hours','Logs',
    ...Array.from({ length: punchColumns }, (_, i) => `Punch ${i + 1}`)];
  const asCells = (r, i) => [i + 1, r.device, r.punchedBy, r.staffId, r.fullName, r.postShort, r.deptShort, r.branchShort,
    r.dateText, r.timeIn || '', r.timeOut || '', r.hours, r.logs,
    ...Array.from({ length: punchColumns }, (_, n) => {
      const p = r.punches[n];
      return p ? `${p.time} (${badgeOf(p).label})` : '';
    })];

  const handlePrint = () => {
    if (!rows.length) return;
    const cell = 'padding:3px 4px;border:1px solid #dedede;font-size:8.5px;';
    const contentHtml = `<table style="width:100%;border-collapse:collapse;">
      <thead><tr>${headers.map(h => `<th style="${cell}background:#efefef;color:#374151;">${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((r, i) => `<tr>${asCells(r, i).map(v => `<td style="${cell}">${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>`;
    openPrintWindow(buildPrintDoc({ settings, language, reportTitle:'Multiple Raw Logs', reportSub: reportSub(), contentHtml, isLandscape:true }), true);
  };

  const exportExcel = async () => {
    if (!rows.length) return;
    const company = language === 'np'
      ? (settings.companyNameNp || settings.companyNameEn || '')
      : (settings.companyNameEn || settings.companyNameNp || '');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Multiple Raw Logs');
    [company, 'Multiple Raw Logs', reportSub()].forEach((text, i) => {
      const row = ws.addRow([text]);
      ws.mergeCells(row.number, 1, row.number, headers.length);
      row.getCell(1).font = i < 2 ? { bold:true, size:12 } : { size:10 };
    });
    const border = { style:'thin', color:{ argb:'FFDEDEDE' } };
    [headers, ...rows.map(asCells)].forEach((cells, i) => {
      ws.addRow(cells).eachCell({ includeEmpty:true }, c => {
        c.border = { top:border, bottom:border, left:border, right:border };
        if (i === 0) { c.font = { bold:true }; c.fill = { type:'pattern', pattern:'solid', fgColor:{ argb:'FFEFEFEF' } }; }
      });
    });
    [6, 24, 18, 12, 26, 12, 12, 14, 16, 10, 10, 8, 6].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    for (let c = 14; c <= headers.length; c++) ws.getColumn(c).width = 20;
    const buffer = await wb.xlsx.writeBuffer();
    downloadBlob(new Blob([buffer], { type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `MultipleRawLogs_${range.start}_${range.end}.xlsx`);
  };

  const fy = getCurrentFiscalYear(settings.fiscalYears || []);
  const DatePicker = useNP ? NepaliDatePicker : EnglishDatePicker;

  return (
    <div className="page-container">
      <div className="page-header" style={{ marginBottom:8 }}>
        <div>
          <h1 className="page-title">
            🗂️ {L('बहु कच्चा लग','Multiple Raw Logs')}
            {fy && (
              <span style={{ marginLeft:10, background:'#eff6ff', color:'#1a56db', borderRadius:6, padding:'1px 8px', fontSize:12, fontWeight:600 }}>
                {fy.name}
              </span>
            )}
          </h1>
        </div>
        <div style={{ display:'flex', gap:8 }}>
          <button onClick={exportExcel} disabled={!rows.length}
            style={{ height:34, padding:'0 14px', background:'#f0fdf4', border:'1px solid #86efac', color:'#15803d', borderRadius:6, fontSize:13, fontWeight:600, cursor:'pointer' }}>
            📥 {L('Excel','Excel')}
          </button>
          <button onClick={handlePrint} disabled={!rows.length}
            style={{ height:34, padding:'0 14px', background:'#eff6ff', border:'1px solid #93c5fd', color:'#1d4ed8', borderRadius:6, fontSize:13, fontWeight:600, cursor:'pointer' }}>
            🖨️ {L('प्रिन्ट','Print')}
          </button>
        </div>
      </div>

      {/* ── Filter bar ── */}
      <div style={{ display:'flex', alignItems:'center', gap:10, flexWrap:'wrap', background:'white',
        border:'1px solid #e5e7eb', borderRadius:8, padding:'10px 14px', marginBottom:10 }}>
        <FieldLabel>{L('अवधि','Period')}</FieldLabel>
        <select className="form-control" style={selectStyle(105)} value={period} onChange={e => setPeriod(e.target.value)}>
          <option value="day">{L('दिन','Day')}</option>
          <option value="month">{L('महिना','Month')}</option>
          <option value="range">{L('मिति दायरा','Date Range')}</option>
        </select>
        <select className="form-control" style={selectStyle(75)} value={useNP ? 'np' : 'en'} onChange={e => switchCalendar(e.target.value === 'np')}>
          <option value="np">BS</option>
          <option value="en">AD</option>
        </select>
        {period === 'month' && (
          <>
            <select className="form-control" style={selectStyle(95)} value={year} onChange={e => setYear(+e.target.value)}>
              {(useNP ? reportBsYears(settings.fiscalYears, todayBS) : reportAdYears(settings.fiscalYears, now.getFullYear()))
                .filter(Boolean).map(y => <option key={y} value={y}>{y}</option>)}
            </select>
            <select className="form-control" style={selectStyle(125)} value={month} onChange={e => setMonth(+e.target.value)}>
              {(useNP ? (language === 'np' ? BS_MONTHS_NP : BS_MONTHS_EN) : MONTHS_EN)
                .map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
            </select>
          </>
        )}
        {period === 'day' && <div style={{ width:150 }}><DatePicker value={day} onChange={setDay} maxToday={false} /></div>}
        {period === 'range' && (
          <>
            <div style={{ width:150 }}><DatePicker value={from} onChange={setFrom} maxToday={false} /></div>
            <span style={{ color:'#6b7280' }}>→</span>
            <div style={{ width:150 }}><DatePicker value={to} onChange={setTo} maxToday={false} /></div>
          </>
        )}

        <FieldLabel>{L('शाखा','Branch')}</FieldLabel>
        <div style={{ width:200 }}>
          <SearchableCheckSelect options={branchOptions} value={branch} onChange={setBranch} allLabel={L('सबै शाखा','All Branches')} />
        </div>
        <FieldLabel>{L('डिभाइस','Device')}</FieldLabel>
        <div style={{ width:230 }}>
          <SearchableCheckSelect options={deviceOptions} value={device} onChange={setDevice} allLabel={L('सबै डिभाइस','All Devices')} />
        </div>
        <button className="btn btn-outline btn-sm" style={{ height:36 }} onClick={() => setReload(n => n + 1)} disabled={loading || !rangeOk} title={L('पुनः लोड','Reload')}>🔃</button>
      </div>

      {/* ── Log count tabs + summary ── */}
      <div style={{ display:'flex', alignItems:'center', gap:10, flexWrap:'wrap', marginBottom:10 }}>
        <div style={{ display:'flex', border:'1px solid #d1d5db', borderRadius:8, overflow:'hidden' }}>
          {[['all', L('सबै लग','All Logs')], ['multi', L('बहु लग','Multiple Logs')], ['single', L('एकल लग','Single Log')]].map(([v, label]) => (
            <button key={v} onClick={() => setLogMode(v)}
              style={{ padding:'6px 14px', border:'none', cursor:'pointer', fontSize:13, fontWeight:600,
                background: logMode === v ? '#1a56db' : 'white', color: logMode === v ? 'white' : '#374151' }}>
              {label}
            </button>
          ))}
        </div>
        <div style={{ background:'white', border:'1px solid #e5e7eb', borderRadius:6, padding:'5px 14px', fontSize:13, color:'#374151' }}>
          {deviceName || L('सबै डिभाइस','All Devices')}: <strong>{logCount}</strong> {L('लग','log(s)')} · <strong>{staffCount}</strong> {L('कर्मचारी','staff')}
        </div>
      </div>

      {(error || !rangeOk) && (
        <div style={{ background:'#fee2e2', border:'1px solid #fca5a5', borderRadius:8, padding:'10px 16px', marginBottom:10, color:'#991b1b', fontWeight:600 }}>
          ❌ {error || L(`मिति दायरा १ देखि ${MAX_DAYS} दिनको छान्नुस`, `Select a date range of 1 to ${MAX_DAYS} days`)}
        </div>
      )}

      <DataGrid
        columns={columns}
        data={rows}
        loading={loading}
        defaultPageSize={25}
        pageSizeOptions={[25, 50, 100, 500]}
        searchPlaceholder={L('कर्मचारी, आईडी, डिभाइस खोज्नुस...','Search staff, ID, device...')}
        extraSearchFields={['post', 'department', 'branch', 'dateText', 'pin', 'methodText']}
        showCheckbox={false}
        showFilterButton={false}
        autoWidth={true}
      />
    </div>
  );
};

export default MultipleRawLogsReport;
