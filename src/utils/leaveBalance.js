/* Leave balance shown while posting / applying for leave. Same rule as the server's "Provide Only on
   Balance" check (checkLeaveBalance in server/routes/leaves.js): previous-year + current-year opening +
   credits, minus approved AND pending leaves of the default fiscal year only.

   Returns { [leaveTypeShort]: { available, pending } }, or null when no fiscal year is configured.
   `pending` is the part already held by applications not yet approved — the Leave Report counts
   approved leave only, so this explains why the two figures can differ. */
export function leaveBalanceByType({ settings, opening, leaves, leaveBalances, empId }) {
  const fys = settings.fiscalYears || [];
  const fy = fys.find(f => f.isDefault) || fys[0];
  if (!fy || !empId) return null;
  const id = String(empId);
  const fyId = String(fy.id);
  const start = String(fy.startDate).slice(0, 10), end = String(fy.endDate).slice(0, 10);
  const credits = (leaveBalances || []).find(b => String(b.employeeId) === id);
  const mine = (leaves || []).filter(l => {
    const d = String(l.fromDate || '').slice(0, 10);
    return String(l.employeeId) === id && (l.status === 'approved' || l.status === 'pending') && d >= start && d <= end;
  });
  const sum = (list) => list.reduce((s, l) => s + Number(l.days || 0), 0);

  const result = {};
  (settings.leaveTypeConfigs || []).forEach(lt => {
    const code = lt.shortName;
    const total = Number(opening['prev_' + fyId]?.[id]?.[code] ?? 0)
      + Number(opening[fyId]?.[id]?.[code] ?? 0)
      + Number(credits?.[code] || 0);
    const ofType = mine.filter(l => l.leaveTypeCode === code);
    result[code] = {
      available: Math.max(0, total - sum(ofType)),
      pending: sum(ofType.filter(l => l.status === 'pending')),
    };
  });
  return result;
}
