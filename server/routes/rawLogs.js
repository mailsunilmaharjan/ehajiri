/**
 * Multiple Raw Logs report
 * GET /api/attendance/raw-logs?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * One row per device × staff member × calendar day (Nepal time), with every
 * punch recorded on that device in time order. Punches are raw: no shift-day
 * bucketing, roster or "Log Duration for Time Out" rule is applied.
 * Approved manual postings are listed under their own "Manual Posting" device.
 *
 * Every punch carries:
 *   source     device | computer | mobile | online | manual
 *   method     how it was verified on a device: finger | face | palm | card |
 *              pin | combo | null (the device did not report it)
 *   deviceName the attendance device, or e.g. "Chrome on Windows" for an online punch
 *
 * Scope follows the org hierarchy (resolveOrgEmployeeIds): admin sees every
 * punch, including PINs not linked to any staff; managers / department roles
 * see their own branches / departments; everyone else sees only their own.
 */
import express from 'express';
import pool    from '../db.js';
import { resolveOrgEmployeeIds } from './orgScope.js';
import { logError } from '../utils/logError.js';
import { LOG_KIND_SQL, methodOf } from '../utils/punchVerify.js';

const router = express.Router();

const MAX_DAYS = 92;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/* "Chrome on Windows" / "eHajiri App on Android" from the browser string saved with an online punch. */
const describeAgent = (info) => {
  const ua = String(info || '').split('|')[0];
  if (!ua.trim()) return null;
  const mobile = /Mobi|Android|iPhone|iPad|iPod|eHajiri/i.test(ua);
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  const app = /eHajiri|; wv\)/.test(ua) ? 'eHajiri App'
    : /Edg(A|iOS)?\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  // Android phone model, when the browser still sends it ("Android 16; SM-A245F Build/…")
  const model = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build\/|\))/)?.[1];
  const where = model && model !== 'K' ? `${os} ${model}` : os;
  return { source: mobile ? 'mobile' : 'computer', name: where ? `${app} on ${where}` : app };
};

router.get('/', async (req, res) => {
  const from = String(req.query.from || '').trim();
  const to   = String(req.query.to   || '').trim();
  const days = ISO_DATE.test(from) && ISO_DATE.test(to)
    ? Math.round((new Date(to) - new Date(from)) / 86400000) + 1 : 0;
  if (!(days >= 1 && days <= MAX_DAYS)) {
    return res.status(400).json({ error: `Select a valid date range of up to ${MAX_DAYS} days.` });
  }

  try {
    const ids = await resolveOrgEmployeeIds(req);   // null = no restriction
    const params = [from, to];
    if (ids) params.push(ids);
    const scope = (col) => (ids ? `AND ${col} = ANY($3::int[])` : '');

    const [punchRes, deviceRes] = await Promise.all([
      pool.query(`
        WITH punches AS (
          SELECT COALESCE(l.device_sn, '') AS device_key, l.pin::text AS pin, l.employee_id,
                 l.check_time, ${LOG_KIND_SQL} AS kind,
                 l.verify_type::int AS verify_type, l.check_type::int AS check_type
          FROM   zkteco_attendance_logs l
          WHERE  l.check_time >= $1::date AND l.check_time < $2::date + 1 ${scope('l.employee_id')}
          UNION ALL
          SELECT 'MANUAL', NULL, m.employee_id, (m.date + m.check_in)::timestamp::timestamptz, 'manual', NULL, NULL
          FROM   attendance_manual_postings m
          WHERE  m.date BETWEEN $1::date AND $2::date AND m.status = 'approved' AND m.check_in IS NOT NULL ${scope('m.employee_id')}
          UNION ALL
          SELECT 'MANUAL', NULL, m.employee_id, (m.date + m.check_out)::timestamp::timestamptz, 'manual', NULL, NULL
          FROM   attendance_manual_postings m
          WHERE  m.date BETWEEN $1::date AND $2::date AND m.status = 'approved' AND m.check_out IS NOT NULL ${scope('m.employee_id')}
        )
        SELECT p.device_key, p.employee_id,
               COALESCE(p.pin, u.device_id)       AS pin,
               to_char(p.check_time, 'YYYY-MM-DD') AS day,
               to_char(p.check_time, 'HH24:MI:SS') AS time,
               EXTRACT(EPOCH FROM p.check_time)    AS epoch,
               p.kind, p.verify_type, p.check_type,
               u.employee_id AS staff_code, u.full_name, u.position, u.department, u.branch,
               u.ranking_order, oa.agent,
               CASE WHEN u.id IS NULL THEN
                 (SELECT zu.name FROM zkteco_users zu
                  WHERE zu.device_sn = p.device_key AND zu.pin = p.pin LIMIT 1)
               END AS device_user_name
        FROM   punches p
        LEFT   JOIN users u ON u.id = p.employee_id
        /* an approved online punch is copied into the logs with the same time (to the millisecond) */
        LEFT   JOIN LATERAL (
          SELECT CASE WHEN abs(extract(epoch FROM o.check_in_at - p.check_time)) < 1
                      THEN o.check_in_device ELSE o.check_out_device END AS agent
          FROM   online_attendance o
          WHERE  p.device_key = 'ONLINE' AND o.employee_id = p.employee_id
            AND  (abs(extract(epoch FROM o.check_in_at  - p.check_time)) < 1
               OR abs(extract(epoch FROM o.check_out_at - p.check_time)) < 1)
          LIMIT  1
        ) oa ON TRUE
        WHERE  u.id IS NULL OR (u.is_system IS NOT TRUE AND u.role NOT IN ('superAdmin'))
        ORDER  BY p.check_time
      `, params),
      // Registered devices (push and StandAlone), for names and the Device filter.
      pool.query(`
        SELECT serial_number AS key, name FROM zkteco_devices     WHERE serial_number IS NOT NULL AND serial_number <> ''
        UNION ALL
        SELECT serial_number AS key, name FROM standalone_devices WHERE serial_number IS NOT NULL AND serial_number <> ''
      `),
    ]);

    const deviceNames = new Map();
    for (const d of deviceRes.rows) if (!deviceNames.has(d.key)) deviceNames.set(d.key, d.name);
    const nameOf = (key) => {
      if (key === 'MANUAL') return 'Manual Posting';
      if (deviceNames.has(key)) return deviceNames.get(key);
      if (key === 'ONLINE') return 'Online Attendance';
      return key || 'Unknown Device';
    };

    const groups = new Map();
    for (const p of punchRes.rows) {
      const who = p.employee_id != null ? `e${p.employee_id}` : `p${p.pin}`;
      const id = `${p.device_key}|${who}|${p.day}`;
      let row = groups.get(id);
      if (!row) {
        row = {
          id,
          deviceKey : p.device_key,
          device    : nameOf(p.device_key),
          employeeId: p.employee_id,
          staffId   : p.staff_code || p.pin || '',
          pin       : p.pin || '',
          fullName  : p.full_name || p.device_user_name || `Not linked (PIN ${p.pin})`,
          linked    : p.employee_id != null,
          post      : p.position   || '',
          department: p.department || '',
          branch    : p.branch     || '',
          rank      : p.ranking_order ?? null,
          date      : p.day,
          punches   : [],
          first     : Number(p.epoch),
          last      : Number(p.epoch),
        };
        groups.set(id, row);
      }
      let punch;
      if (p.device_key === 'MANUAL') {
        punch = { source: 'manual', method: null, deviceName: row.device };
      } else if (p.device_key === 'ONLINE') {
        const agent = describeAgent(p.agent);
        punch = { source: agent?.source || 'online', method: null, deviceName: agent?.name || row.device };
      } else {
        const code = p.kind === 'push' ? p.check_type : p.kind === 'sdk' ? p.verify_type : null;
        punch = { source: 'device', method: code == null ? null : methodOf(code, p.kind), deviceName: row.device };
      }
      row.punches.push({ time: p.time, ...punch });
      row.last = Number(p.epoch);   // punches arrive in time order
    }

    // Date, then device, then staff ranking order and name.
    const rows = [...groups.values()]
      .map(({ first, last, ...r }) => {
        const hasOut = r.punches.length > 1;
        return {
          ...r,
          // an online row names the computers / phones actually used that day
          device : r.deviceKey === 'ONLINE' ? [...new Set(r.punches.map(x => x.deviceName))].join(', ') : r.device,
          timeIn : r.punches[0].time,
          timeOut: hasOut ? r.punches[r.punches.length - 1].time : null,
          minutes: hasOut ? Math.floor((last - first) / 60) : null,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date)
        || a.device.localeCompare(b.device)
        || (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER)
        || a.fullName.localeCompare(b.fullName));

    // Picker list: every registered device, plus any source seen in these logs.
    const keys = new Set([...deviceNames.keys(), ...rows.map(r => r.deviceKey)]);
    const devices = [...keys]
      .map(key => ({ key, name: nameOf(key) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({ from, to, devices, rows });
  } catch (err) {
    logError('[Attendance/raw-logs]', err);
    res.status(500).json({ error: 'Could not load the raw logs.' });
  }
});

export default router;
