import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useAuth }     from '../../context/AuthContext.jsx';
import { useLanguage } from '../../context/LanguageContext.jsx';
import { useData }     from '../../context/DataContext.jsx';
import { useSettings } from '../../context/SettingsContext.jsx';
import { makeDateFormatter, formatNepalDateTime } from '../../utils/dateUtils.js';
import DataGrid from '../DataGrid/DataGrid.jsx';
import useRecoApproval from '../../hooks/useRecoApproval.js';
import Avatar from '../Common/Avatar.jsx';
import { SidePanelShell, InfoLine, SectionLabel, DRow, DRowPair, DRowBox, panelBtnStyle } from '../Leave/LeaveVisitPage.jsx';

const StatusBadge = ({ status }) => {
  const { t } = useLanguage();
  const map = {
    pending:     ['badge-warning', 'Pending'],
    recommended: ['badge-info',    'Recommended'],
    approved:    ['badge-success', 'Approved'],
    rejected:    ['badge-danger',  'Rejected'],
  };
  const [cls, label] = map[status] || ['badge-gray', status];
  return <span className={`badge ${cls}`}>{t(label)}</span>;
};

// `embedded` — rendered inside LeaveVisitPage's full-width "Office Visit
// Approval" popup instead of as its own routed page: skips the
// page-container/page-header chrome since the modal shell already provides
// a title + close (see LeaveApproval.jsx's identical prop).
const OfficeVisitApproval = ({ embedded = false } = {}) => {
  const { currentUser } = useAuth();
  const { t }           = useLanguage();
  const { settings }    = useSettings();
  const fd              = makeDateFormatter(settings);
  const {
    // Deliberately the RAW company-wide visits, not filteredVisits — see
    // LeaveApproval.jsx's identical comment: org-hierarchy scoping has
    // nothing to do with the separate "Set Recommendator & Approval"
    // assignment, which can legitimately cross branch/department lines.
    officeVisits, approveVisit, rejectVisit, recommendVisit,
    getEmployeeName, getEmployeeById,
  } = useData();

  const [showPending, setShowPending] = useState(false);
  const [viewId,      setViewId]      = useState(null);   // application open in the right-side panel
  const [comment,     setComment]     = useState('');     // remarks typed in that panel
  const [busy,        setBusy]        = useState(false);
  const [toast,       setToast]       = useState(null);

  /* ── Load reco config ── */
  const { assignments: recoConfig } = useRecoApproval();
  const isRecoCompulsory = settings.recoApprovalCompulsory || false;

  const showToast = (msg, type) => { setToast({ msg, type }); setTimeout(() => setToast(null), 3000); };

  /* ── Helpers ── */
  const isRecommenderFor = (empId, rec) => {
    // the applicant picked one recommender: only that person (admins excepted)
    if (rec?.recoId && String(rec.recoId) !== String(currentUser.id)) return false;
    const r = recoConfig[String(empId)]?.reco;
    const ids = Array.isArray(r) ? r : (r ? [r] : []);
    return ids.map(String).includes(String(currentUser.id));
  };

  const isApproverFor = (empId, rec) => {
    // the applicant picked one approver: only that person (admins excepted)
    if (rec?.approvalId && String(rec.approvalId) !== String(currentUser.id)) return false;
    const a = recoConfig[String(empId)]?.approval;
    const ids = Array.isArray(a) ? a : (a ? [a] : []);
    return ids.map(String).includes(String(currentUser.id));
  };

  // Whether this employee has ANY recommender configured at all — if not,
  // "Recommendation Compulsory" is unsatisfiable for them (nobody exists who
  // could ever recommend it), so it must not block their approver. Mirrors
  // authorizeRecoAction's hasRecommenderConfigured check server-side.
  const hasRecommenderFor = (empId) => {
    const r = recoConfig[String(empId)]?.reco;
    const ids = Array.isArray(r) ? r : (r ? [r] : []);
    return ids.length > 0;
  };

  const canApproveVisit = (visit) =>
    !isRecoCompulsory || !!visit.recommendedBy || !hasRecommenderFor(visit.employeeId);

  // Separation of duties: while Recommendation Compulsory is on AND a
  // recommender is actually configured, whoever is configured as this
  // employee's recommender never sees the Approve button, even if they're
  // also configured as the approver — a different person must sign off.
  // Mirrored server-side in authorizeRecoAction.
  const canShowApprove = (empId) => !(isRecoCompulsory && hasRecommenderFor(empId) && isRecommenderFor(empId));

  /* ── Right-side panel ── */
  // remarks belong to one application: clear them when another is opened
  useEffect(() => { setComment(''); }, [viewId]);
  useEffect(() => {
    if (!viewId) return;
    const onKey = (e) => { if (e.key === 'Escape') setViewId(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewId]);

  /* ── Handle action ── */
  const handleAction = async (id, type) => {
    if (busy) return;
    setBusy(true);
    // See LeaveApproval.handleAction — show a server refusal, not a false success.
    try {
      if (type === 'recommend') {
        await recommendVisit(id, currentUser.id, comment);
        showToast('Office visit recommended successfully', 'success');
      } else if (type === 'approve') {
        await approveVisit(id, currentUser.id, comment);
        showToast(t('Application approved'), 'success');
      } else {
        await rejectVisit(id, currentUser.id, comment);
        showToast(t('Application rejected'), 'danger');
      }
      setViewId(null);
    } catch (err) {
      showToast(err?.message || 'Action failed', 'danger');   // panel stays open, remarks kept
    }
    setBusy(false);
  };

  // Scope everything on this page to applications the current user is
  // actually the assigned recommender/approver for — the action buttons
  // already only appear for those (see amReco/amApprover below), so an
  // unfiltered org-wide list was mostly rows nobody here could act on.
  // Never your own application (unless admin/superAdmin) — see LeaveApproval.
  const isSelf  = (v) => String(v.employeeId) === String(currentUser.id)
    && !['admin', 'superAdmin'].includes(currentUser.role);
  const isMine  = (v) => !isSelf(v) && (isRecommenderFor(v.employeeId, v) || isApproverFor(v.employeeId, v));
  // staff details copied onto each row so the grid can search, sort and filter by them
  const withStaff = (v) => {
    const e = getEmployeeById(v.employeeId);
    return { ...v, staffId: e?.employeeId || '', staffName: getEmployeeName(v.employeeId),
      position: e?.position || '', department: e?.department || '', branch: e?.branch || '' };
  };
  const myVisits = officeVisits.filter(isMine).map(withStaff);
  const pending  = myVisits.filter(v => v.status === 'pending');
  const all      = [...myVisits].sort((a, b) => new Date(b.appliedDate) - new Date(a.appliedDate));

  /* ── Grid columns ── one line per row; the rest of the application is in the right-side panel */
  const columns = [
    { field:'staffId',     header:t('Staff ID'),     width:90,  render:v=><span style={{ color:'#6b7280' }}>{v || '—'}</span> },
    { field:'staffName',   header:t('Name'),         width:170, render:(v, row)=>(
      <span style={{ display:'flex', alignItems:'center', gap:6 }}>
        <Avatar photo={getEmployeeById(row.employeeId)?.profilePhoto} name={v} size={22} />
        {v}
      </span>
    )},
    { field:'position',    header:t('Post'),         width:110 },
    { field:'department',  header:t('Department'),   width:120 },
    { field:'branch',      header:t('Branch'),       width:120 },
    { field:'purpose',     header:'Official Visit',  width:130 },
    { field:'fromDate',    header:t('From Date'),    width:110, render:v=>fd(v) },
    { field:'toDate',      header:t('To Date'),      width:110, render:v=>fd(v) },
    { field:'appliedDate', header:t('Applied Date'), width:110, render:v=>fd(v) },
    { field:'status',      header:t('Status'),       width:120, render:(v, row)=>(
      <span style={{ display:'inline-flex', alignItems:'center', gap:6 }}>
        <StatusBadge status={v} />
        {v === 'pending' && row.recommendedBy && (
          <span style={{ color:'#059669' }} title={`${t('Recommended By')}: ${getEmployeeName(row.recommendedBy)}`}>✓</span>
        )}
      </span>
    )},
  ];
  // click a row (or move with the arrow keys) to open it; click it again to close
  const gridProps = {
    columns,
    toolbarRightInset: viewId ? 456 : 0,
    onRowClick: (row) => setViewId(cur => cur === row.id ? null : row.id),
    onFocusChange: (row) => setViewId(row.id),
  };

  // read from the live list, so the panel always shows the application's current state
  const view = viewId ? myVisits.find(v => v.id === viewId) : null;
  const renderPanel = () => {
    const open          = view.status === 'pending';
    const approver      = isApproverFor(view.employeeId, view);
    const canReco       = open && isRecommenderFor(view.employeeId, view) && !view.recommendedBy;
    const canApproveBtn = open && approver && canShowApprove(view.employeeId);
    const canReject     = open && approver;
    const canAct        = canReco || canApproveBtn || canReject;
    const allowed       = canApproveVisit(view);
    const when          = (at, date) => at ? formatNepalDateTime(at, fd) : fd(date);
    const intl          = view.visitType === 'International';
    // in a portal so it sits above the pending-applications popup as well as the page
    return createPortal(
      <div style={{ position:'relative', zIndex:1500 }} onClick={e => e.stopPropagation()}>
        <SidePanelShell
          avatarPhoto={getEmployeeById(view.employeeId)?.profilePhoto}
          avatarName={view.staffName}
          infoLine={<InfoLine items={[
            { label:'Staff ID',   value:view.staffId },
            { label:'Post',       value:view.position },
            { label:'Department', value:view.department },
            { label:'Branch',     value:view.branch },
          ]} />}
          subtitle={
            <div style={{ background:'#eff6ff', border:'1.5px solid #bfdbfe', borderRadius:8, padding:'8px 12px', marginTop:4, color:'#1e40af' }}>
              {t('Official Visit')}: <strong style={{ fontSize:13.5 }}>{view.officialVisit || view.purpose || '—'}</strong>
            </div>
          }
          statusBadge={<StatusBadge status={view.status} />}
          onClose={() => setViewId(null)}
          footer={<>
            {canReco && (
              <button style={panelBtnStyle('success')} disabled={busy} onClick={() => handleAction(view.id, 'recommend')}>👍 {t('Recommend')}</button>
            )}
            {canApproveBtn && (
              <button style={{ ...panelBtnStyle('success'), opacity: allowed ? 1 : 0.4, cursor: allowed ? 'pointer' : 'not-allowed' }}
                disabled={busy || !allowed} title={allowed ? '' : 'Awaiting recommendation first'}
                onClick={() => handleAction(view.id, 'approve')}>✓ {t('Approve')}</button>
            )}
            {canReject && (
              <button style={panelBtnStyle('danger')} disabled={busy} onClick={() => handleAction(view.id, 'reject')}>✗ {t('Reject')}</button>
            )}
            {!canAct && (
              <button style={panelBtnStyle()} onClick={() => setViewId(null)}>{t('Close')}</button>
            )}
          </>}
        >
          <SectionLabel>🗓️ {t('Application Details')}</SectionLabel>
          <DRowPair
            left={{ icon: intl ? '🌍' : '🇳🇵', label:'Visit Type', value: view.visitType || 'National' }}
            right={{ icon:'🌐', label:'Country', value: intl ? (view.country || '—') : 'Nepal' }}
          />
          <DRow icon="📍" label="Address" value={view.address || view.location} />
          <DRowPair
            left={{ icon:'📆', label:t('From Date'), value:fd(view.fromDate) }}
            right={{ icon:'📆', label:t('To Date'),  value:fd(view.toDate) }}
          />
          <DRow icon="🗓️" label={t('Applied Date')} value={fd(view.appliedDate)} />
          <DRowBox icon="📝" label="Description" value={view.description || view.reason} />

          {(view.recommendedBy || view.approvedBy) && (
            <div style={{ marginTop:16 }}>
              <SectionLabel color="#059669">✅ {t('Recommendation & Approval Details')}</SectionLabel>
              {view.recommendedBy && (
                <DRow icon="👍" label={t('Recommended By')} value={`${getEmployeeName(view.recommendedBy)} · ${when(view.recommendedAt, view.recommendedDate)}`} />
              )}
              <DRowBox icon="💭" label={t('Recommend Comment')} value={view.recommendComment} bg="#f0fdf4" border="#bbf7d0" color="#059669" />
              {view.approvedBy && (
                <DRow icon="✅" label={view.status === 'rejected' ? t('Rejected By') : t('Approved By')}
                  value={`${getEmployeeName(view.approvedBy)} · ${when(view.approvedAt, view.approvedDate)}`} />
              )}
            </div>
          )}
          <DRowBox icon="🗨️" label={t('Comment')} value={view.comment} bg="#f9fafb" border="#e5e7eb" color="#374151" />

          {canAct && (
            <div className="form-group" style={{ marginTop:16 }}>
              <label className="form-label">{t('Remarks')} ({t('Optional')})</label>
              <textarea className="form-control" rows={3} placeholder={t('Enter comment')}
                value={comment} onChange={e => setComment(e.target.value)} />
            </div>
          )}
        </SidePanelShell>
      </div>,
      document.body
    );
  };

  return (
    <div className={embedded ? '' : 'page-container'}>
      {!embedded && (
        <div className="page-header">
          <div>
            <h1 className="page-title">✅ {t('Visit Approval')}</h1>
            <div style={{ display:'flex', alignItems:'center', gap:10, marginTop:4, flexWrap:'wrap' }}>
              <p className="page-subtitle" style={{ margin:0 }}>{pending.length} {t('Pending Approvals')}</p>
              {isRecoCompulsory && (
                <span style={{ fontSize:12, fontWeight:700, padding:'2px 10px', borderRadius:10,
                  background:'#fef3c7', color:'#92400e', border:'1px solid #fde68a' }}>
                  ⚠️ Recommendation Compulsory
                </span>
              )}
            </div>
          </div>
        </div>
      )}
      {embedded && isRecoCompulsory && (
        <div style={{ marginBottom:14 }}>
          <span style={{ fontSize:12, fontWeight:700, padding:'2px 10px', borderRadius:10,
            background:'#fef3c7', color:'#92400e', border:'1px solid #fde68a' }}>
            ⚠️ Recommendation Compulsory
          </span>
        </div>
      )}

      {/* Stats — compact pills, matching the Staff Detail summary chips */}
      <div style={{ display:'flex', gap:10, flexWrap:'wrap', marginBottom:20 }}>
        {[
          { label:t('Pending'),   count:myVisits.filter(v=>v.status==='pending').length,  bg:'#fdf3d0', color:'#92400e' },
          { label:'Recommended',  count:myVisits.filter(v=>!!v.recommendedBy).length,     bg:'#d1fae5', color:'#059669' },
          { label:t('Approved'),  count:myVisits.filter(v=>v.status==='approved').length, bg:'#d1fae5', color:'#0e9f6e' },
          { label:t('Rejected'),  count:myVisits.filter(v=>v.status==='rejected').length, bg:'#fde8e8', color:'#f05252' },
        ].map((s, i) => (
          <span key={i} onClick={i === 0 ? () => setShowPending(true) : undefined} title={i === 0 ? 'Click to view pending applications' : undefined} style={{ display:'inline-flex', alignItems:'center', gap:6, background:s.bg, color:s.color, borderRadius:6, padding:'3px 12px', fontSize:12, fontWeight:600, cursor: i === 0 ? 'pointer' : 'default', textDecoration: i === 0 ? 'underline' : 'none' }}>
            {s.label}: <strong style={{ fontSize:14 }}>{s.count}</strong>
          </span>
        ))}
      </div>

      {/* Pending applications — shown in a popup grid (only the ones assigned to me) */}
      {showPending && (
        <div className="modal-overlay" onClick={() => setShowPending(false)}>
          <div className="modal" style={{ width:"min(1150px, 96vw)", maxWidth:"96vw" }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h2>⏳ Pending Office Visit Applications ({pending.length})</h2>
              <button className="modal-close" onClick={() => setShowPending(false)}>✕</button>
            </div>
            <div className="modal-body">
              <DataGrid {...gridProps} data={pending} defaultPageSize={10}
                showSearch={true} searchPlaceholder={t("Search")+"..."} compact={true} />
            </div>
            <div className="modal-footer">
              <button className="btn btn-outline" onClick={() => setShowPending(false)}>{t("Close")}</button>
            </div>
          </div>
        </div>
      )}

      {/* Full grid */}
      <DataGrid {...gridProps} data={embedded ? pending : all} defaultPageSize={10}
        showSearch={true} searchPlaceholder={t('Search')+'...'} title={t('Visit Applications')} compact={true} />

      {view && renderPanel()}

      {toast && (
        <div className="toast-container">
          <div className={`toast toast-${toast.type}`}>
            <span>{toast.type === 'success' ? '✅' : '❌'}</span>
            <span>{toast.msg}</span>
          </div>
        </div>
      )}
    </div>
  );
};

export default OfficeVisitApproval;
