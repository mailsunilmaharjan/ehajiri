/**
 * Reading the verify mode and in/out state of a zkteco_attendance_logs row.
 * Which stored column holds which depends on the pipeline that wrote the row.
 */

/* SQL over alias `l`:
 *   sdk  : StandAlone sync, sync agents and Excel import store the verify mode in verify_type.
 *   push : ADMS lines are "PIN <tab> time <tab> status <tab> verify ..." and parseAttlog stores
 *          the STATUS (in/out) in verify_type and the VERIFY MODE in check_type.
 *   file : USB log file uploaded for a StandAlone-only device — column order differs, so unknown. */
export const LOG_KIND_SQL = `
  CASE
    WHEN l.raw_line ~ '^(AGENT_|STANDALONE_SDK|REMOTE_SYNC|XLSX)' THEN 'sdk'
    WHEN strpos(l.raw_line, chr(9)) > 0 THEN
      CASE WHEN EXISTS (SELECT 1 FROM standalone_devices s WHERE s.serial_number = l.device_sn)
            AND NOT EXISTS (SELECT 1 FROM zkteco_devices z WHERE z.serial_number = l.device_sn)
           THEN 'file' ELSE 'push' END
    ELSE 'sdk'
  END`;

/* ZKTeco verify-mode codes. Code 2 means card on the SDK and PIN on push devices. Code 0 is
 * sent both for a PIN and by devices that never report the mode, so it is left unspecified. */
export const methodOf = (code, kind) => {
  switch (code) {
    case 1:  return 'finger';
    case 15: return 'face';
    case 25: return 'palm';
    case 4:  return 'card';
    case 3:  return 'pin';
    case 2:  return kind === 'push' ? 'pin' : 'card';
    default: return code >= 5 && code <= 20 ? 'combo' : null;
  }
};

const METHOD_LABELS = { finger:'Finger', face:'Face', palm:'Palm', card:'Card', pin:'PIN', combo:'Combined' };

/* Adds verify_label and punch_state to a log row selected as `l.*` plus `kind` (LOG_KIND_SQL).
 * The stored columns are returned unchanged. */
export const describeLogRow = ({ kind, ...row }) => {
  if (row.device_sn === 'ONLINE') return { ...row, verify_label: 'Online', punch_state: row.check_type };
  const code = kind === 'push' ? row.check_type : kind === 'sdk' ? row.verify_type : null;
  return {
    ...row,
    verify_label: (code == null ? null : METHOD_LABELS[methodOf(Number(code), kind)]) || 'Not reported',
    punch_state : kind === 'push' ? row.verify_type : row.check_type,
  };
};
