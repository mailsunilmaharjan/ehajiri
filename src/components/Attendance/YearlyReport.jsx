import React, { useState, useEffect, useCallback } from 'react';
import { useLanguage } from '../../context/LanguageContext.jsx';
import { useSettings } from '../../context/SettingsContext.jsx';
import { useData }     from '../../context/DataContext.jsx';
import api             from '../../api/client.js';
import useDateFormat   from '../../hooks/useDateFormat.js';
import ViewYearlyBtn   from './ViewYearlyBtn.jsx';
import PeoplePanel, { toPerson } from '../Dashboard/PeoplePanel.jsx';
import { useNavigate } from 'react-router-dom';
import { adToBS, toNepaliDigits, getNepalNow, getNepalTodayISO, getCurrentFiscalYear } from '../../utils/dateUtils.js';
import LoadingIndicator from '../Common/LoadingIndicator.jsx';
import { reportBsYears, reportAdYears } from '../../utils/dateUtils.js';

const BS_MONTHS  = ['Bai','Jes','Asa','Shr','Bha','Ash','Kar','Man','Pou','Mag','Fal','Cha'];
const AD_MONTHS  = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

const minsToHHMM = (m) => {
  const h = Math.floor(Math.abs(m) / 60), min = Math.abs(m) % 60;
  return `${String(h).padStart(2,'0')}:${String(min).padStart(2,'0')}`;
};

/* ── Compact stat chip ── */
const Chip = ({ label, value, color, bg }) => (
  <div style={{ background:bg, border:`1px solid ${color}33`, borderRadius:10,
    padding:'12px 18px', textAlign:'center', flex:1, minWidth:100 }}>
    <div style={{ fontSize:22, fontWeight:800, color, lineHeight:1.2 }}>{value}</div>
    <div style={{ fontSize:11, color:'#6b7280', marginTop:3, fontWeight:500 }}>{label}</div>
  </div>
);

/* ── Trend bar chart (monthly) ── */
const TrendChart = ({ trend, useNP }) => {
  const MAX_H = 70;
  const months = useNP ? BS_MONTHS : AD_MONTHS;
  const maxVal = trend.reduce((mx,m) => Math.max(mx, m.present + m.absent + m.leave), 1);
  return (
    <div style={{ display:'flex', alignItems:'flex-end', gap:6, overflowX:'auto', paddingBottom:4 }}>
      {trend.map((m, i) => {
        const tot  = m.present + m.absent + m.leave || 1;
        const pH   = Math.round((m.present / maxVal) * MAX_H);
        const aH   = Math.round((m.absent  / maxVal) * MAX_H);
        const lH   = Math.round((m.leave   / maxVal) * MAX_H);
        return (
          <div key={i} style={{ display:'flex', flexDirection:'column', alignItems:'center', gap:2, flex:1, minWidth:28 }}>
            <div style={{ display:'flex', alignItems:'flex-end', gap:1, height:MAX_H }}>
              <div title={`Present: ${m.present}`} style={{ width:7, height:pH||1, background:'#059669', borderRadius:'2px 2px 0 0', transition:'height .4s' }} />
              <div title={`Absent: ${m.absent}`}   style={{ width:7, height:aH||1, background:'#dc2626', borderRadius:'2px 2px 0 0', transition:'height .4s' }} />
              <div title={`Leave: ${m.leave}`}     style={{ width:7, height:lH||1, background:'#7c3aed', borderRadius:'2px 2px 0 0', transition:'height .4s' }} />
            </div>
            <span style={{ fontSize:9, color:'#9ca3af', fontWeight:600 }}>{months[i]}</span>
          </div>
        );
      })}
    </div>
  );
};

/* ════════════════════════════════════════════════════════════
   MAIN COMPONENT
════════════════════════════════════════════════════════════ */
const YearlyReport = () => {
  const { language } = useLanguage();
  const { settings } = useSettings();
  const L  = (np, en) => language === 'np' ? np : en;
  const fd = useDateFormat();
  const { rosterVersion, getEmployeeById } = useData();
  const navigate = useNavigate();

  const now    = getNepalNow();
  const useNP  = settings.defaultCalendar === 'np';
  const todayBS = adToBS(getNepalTodayISO());
  const initYear = useNP ? (todayBS?.year || now.getFullYear()) : now.getFullYear();

  const [year,    setYear]    = useState(initYear);
  const [data,    setData]    = useState(null);
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState(null);
  const currentFY = getCurrentFiscalYear(settings.fiscalYears || []);
  const fmt = v => settings.nepaliDigits ? toNepaliDigits(v) : String(v);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const params = useNP
        ? `bsYear=${year}`
        : `year=${year}`;
      const res = await api.get(`/attendance/yearly-analytics?${params}&orgScope=1`);
      setData(res);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, [year, useNP]);

  useEffect(() => { load(); }, [load, rosterVersion]);

  const s   = data?.summary   || {};
  const r   = data?.rankings  || {};
  const trend = data?.monthlyTrend || [];

  const yearLabel = useNP ? `${fmt(year)} BS` : String(year);

  const joined = (p) => p.joinDate > `${data?.year || year}-01-01` ? ` · joined ${p.joinDate}` : '';
  const rankPanel = ({ title, tone, list, status, note, report, emptyText, limit = 5 }) => (
    <PeoplePanel title={title} tone={tone} emptyText={emptyText} count={limit ? undefined : (list || []).length}
      dateLabel={yearLabel} onDateClick={() => navigate(`/attendance/reports/yearly/${report}?year=${year}`)}
      people={(limit ? (list || []).slice(0, limit) : (list || [])).map((p, i) =>
        toPerson(p, getEmployeeById(p.id), { rank: i + 1, status: status(p), note: note?.(p) }))} />
  );

  return (
    <div className="page-container">

      {/* ── Header ── */}
      <div className="page-header">
        <div>
          <h1 className="page-title">📊 {L('वार्षिक विश्लेषण','Yearly Staff Analytics')}</h1>
          <p className="page-subtitle" style={{ margin:0 }}>
            {currentFY && (
              <span style={{ background:'#eff6ff', color:'#1a56db', borderRadius:6,
                padding:'1px 8px', fontSize:12, fontWeight:600, marginRight:8 }}>
                {currentFY.name}
              </span>
            )}
            {yearLabel} — {L('वार्षिक कर्मचारी प्रदर्शन विश्लेषण','Annual Staff Performance Analysis')}
          </p>
        </div>
        <div style={{ display:'flex', alignItems:'center', gap:8 }}>
          <ViewYearlyBtn year={year} useNP={useNP} currentPath="/attendance/reports/yearly" />
        </div>
      </div>

      {/* ── Year selector ── */}
      <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:20, flexWrap:'wrap' }}>
        <select className="form-control" style={{ width: useNP?115:85, height:36, fontSize:13 }}
          value={year} onChange={e => setYear(+e.target.value)}>
          {useNP
            ? reportBsYears(settings.fiscalYears, todayBS).filter(Boolean).map(y => (
                <option key={y} value={y}>{settings.nepaliDigits ? toNepaliDigits(y) : y} BS</option>))
            : reportAdYears(settings.fiscalYears, now.getFullYear()).map(y => (
                <option key={y} value={y}>{y}</option>))
          }
        </select>
        <button className="btn btn-outline btn-sm" style={{ height:36 }} onClick={load} disabled={loading}>🔃</button>
        {loading && <span style={{ fontSize:13, color:'#9ca3af' }}>Analysing year…</span>}
      </div>

      {error && (
        <div style={{ background:'#fee2e2', border:'1px solid #fca5a5', borderRadius:8,
          padding:'10px 16px', marginBottom:16, color:'#991b1b', fontWeight:600 }}>❌ {error}</div>
      )}

      {loading && <LoadingIndicator label={`Analysing ${yearLabel} data…`} />}

      {data && !loading && (
        <>

          {/* ── Year calendar stats row ── */}
          <div style={{ display:'flex', gap:10, marginBottom:20, flexWrap:'wrap', alignItems:'stretch' }}>
            <Chip label={L('जम्मा दिन','Total No. of Days')}                value={fmt(s.totalDays||0)}        color="#1a56db" bg="#eff6ff" />
            <Chip label={L('जम्मा सप्ताहन्त','Total Weekends')}              value={fmt(s.weekendDays||0)}      color="#6b7280" bg="#f3f4f6" />
            <Chip label={L('जम्मा सार्वजनिक बिदा','Total Public Holiday')}    value={fmt(s.holidayDays||0)}      color="#d97706" bg="#fef3c7" />
            <Chip label={L('उपस्थित हुनुपर्ने दिन','Total Need to be Present Days')} value={fmt(s.totalWorkingDays||0)} color="#065f46" bg="#d1fae5" />
          </div>

          {/* ── Ranking cards ── */}
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(min(400px,100%),1fr))',
            gap:14, marginBottom:20 }}>
            {rankPanel({ title: L('सबैभन्दा समयनिष्ठ','Most Punctual Staff'), tone: 'green', list: r.mostPunctual,
              status: p => `${p.punctualScore}%`, report: 'present-absent', emptyText: 'No punctuality data',
              note: p => `${p.presentDays}P · ${p.lateCount}L · ${p.totalWorkingDays}wd${joined(p)}` })}
            {rankPanel({ title: L('कम हाजिरी दर','Most Unpunctual Staff'), tone: 'red', list: r.leastPunctual,
              status: p => `${p.attRate}%`, report: 'present-absent', emptyText: 'No data',
              note: p => `${p.absentDays}A · ${p.lateCount}L · ${p.totalWorkingDays}wd${joined(p)}` })}
            {rankPanel({ title: L('सबैभन्दा बढी ढिला','Most Late Arrivals'), tone: 'orange', list: r.mostLate,
              status: p => `${p.lateCount} times`, report: 'late-early', emptyText: 'No late arrivals this year 🎉',
              note: p => `Avg late: ${p.avgLateMins > 0 ? minsToHHMM(p.avgLateMins) : '—'}${joined(p)}` })}
            {rankPanel({ title: L('सबैभन्दा बढी अगाडि बाहिर','Most Early Departures'), tone: 'amber', list: r.mostEarlyOut,
              status: p => `${p.earlyCount} times`, report: 'late-early', emptyText: 'No early departures this year',
              note: p => `Avg early out: ${p.avgEarlyMins > 0 ? minsToHHMM(p.avgEarlyMins) : '—'}${joined(p)}` })}
            {rankPanel({ title: L('सबैभन्दा बढी बिदा','Most Leave Taking'), tone: 'purple', list: r.mostLeave,
              status: p => `${p.leaveDays} days`, report: 'present-absent', emptyText: 'No leave taken this year',
              note: p => `${p.presentDays}P · ${p.totalWorkingDays}wd${joined(p)}` })}
            {rankPanel({ title: L('सबैभन्दा बढी अनुपस्थित','Most Absences'), tone: 'red', list: r.mostAbsent,
              status: p => `${p.absentDays} days`, report: 'absent', emptyText: 'No absences this year 🎉',
              note: p => `Att: ${p.attRate}% · ${p.totalWorkingDays}wd${joined(p)}` })}
            {rankPanel({ title: L('परफेक्ट हाजिरी','Perfect Attendance'), tone: 'teal', list: r.perfectAtt, limit: 0,
              status: p => `${p.presentDays}d ✓`, report: 'present-absent', emptyText: 'No staff with perfect attendance this year' })}
          </div>

          {/* ── Monthly trend ── */}
          <div style={{ background:'#fff', border:'1px solid #e5e7eb', borderRadius:12,
            padding:'18px 20px', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:20 }}>
            <div style={{ fontWeight:700, fontSize:13, color:'#1f2937', marginBottom:14 }}>
              📈 {L('मासिक प्रवृत्ति','Monthly Attendance Trend')}
            </div>
            {trend.length > 0
              ? <>
                  <TrendChart trend={trend} useNP={useNP} />
                  <div style={{ display:'flex', gap:14, marginTop:10, fontSize:10, color:'#6b7280' }}>
                    <span><span style={{ display:'inline-block', width:8, height:8, background:'#059669', borderRadius:2, marginRight:4 }}/>{L('उपस्थित','Present')}</span>
                    <span><span style={{ display:'inline-block', width:8, height:8, background:'#dc2626', borderRadius:2, marginRight:4 }}/>{L('अनुपस्थित','Absent')}</span>
                    <span><span style={{ display:'inline-block', width:8, height:8, background:'#7c3aed', borderRadius:2, marginRight:4 }}/>{L('बिदा','Leave')}</span>
                  </div>
                </>
              : <div style={{ color:'#9ca3af', fontSize:12, textAlign:'center', padding:'24px 0' }}>No trend data</div>
            }
          </div>

          {/* Empty state */}
          {(data?.allStats||[]).length === 0 && (
            <div style={{ textAlign:'center', padding:'60px', color:'#9ca3af' }}>
              <div style={{ fontSize:40, marginBottom:12 }}>📊</div>
              <div style={{ fontWeight:600, fontSize:15, color:'#374151' }}>
                {L('यस वर्षको डेटा उपलब्ध छैन','No attendance data found for this year')}
              </div>
              <div style={{ fontSize:13, marginTop:6 }}>Punch logs from ZKTeco devices will appear here.</div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default YearlyReport;
