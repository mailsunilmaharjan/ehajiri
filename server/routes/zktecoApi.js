/**
 * ZKTeco REST API Routes — consumed by eHajiri Settings UI
 * Base: /api/zkteco
 *
 * All device operations queue ADMS commands per the Developer Guide.
 * Command formats corrected per Java SDK (Constants.java / DevCmdUtil.java):
 *   OLD: DATA DELETE tableName=user\nUSER\tPIN=X  →  DATA DELETE USERINFO PIN=X
 *   OLD: DATA UPDATE tableName=user\nUSER\t...    →  DATA UPDATE USERINFO PIN=X\t...
 *   OLD: DATA QUERY tableName=user                →  DATA QUERY USERINFO
 *   OLD: SET OPTION ServerLocalTime=...           →  SETTIME YYYY-MM-DD HH:MM:SS  (direct RTC write)
 *   OLD: DATA CLEAR tableName=attlog              →  CLEAR LOG
 *   OLD: RESTART                                  →  REBOOT
 *   OLD: DATA QUERY USERINFO USERINFO             →  DATA QUERY USERINFO  (extra param was wrong)
 *   OLD: ENROLL_FP PIN=X\tName=Y\tFID=Z...       →  ENROLL_FP PIN=X\tFID=Z...  (Name not in spec)
 *
 * ENROLL_FP's Name field was briefly restored here on the strength of an
 * unofficial reference doc showing PIN\tName\tFID\tRETRY\tOVERWRITE — but
 * ZKTeco's own official, dated "Attendance PUSH Communication Protocol
 * 2025-04-29" spec (§12.6.1) documents ENROLL_FP as PIN\tFID\tRETRY\t
 * OVERWRITE only, no Name field at all. Reverted back to that: the official
 * spec outranks the unofficial doc.
 */

import express from 'express';
import pool    from '../db.js';
import { requireRole } from '../middleware/roleGuard.js';
import { logError } from '../utils/logError.js';
import { LOG_KIND_SQL, describeLogRow } from '../utils/punchVerify.js';
import { syncEmailDirectory } from '../services/directorySync.js';

const canManageDevices = requireRole('admin', 'branchManager', 'superAdmin');
import {
  resetDeviceStamp,
  queueCommand,
  formatZkTime,
  parseAttlog,
  saveAttlogs,
  incrementLogCount,
  parseKeyValueLine,
  saveDeviceUser,
  // Java ZktecoService method equivalents
  addOrUpdateUserOnDevice,
  grantAccessWithFinger,
  deleteUserFromDevice,
  unlockDoor,
  rebootDevice,
  cancelAlarm,
  enrollCard,
  checkDevice,
  pushBioPhotoToDevice,
  pushFaceTemplateToDevice,
  recordPushedUserLocally,
  checkValidityWindow,
} from '../services/zktecoService.js';

const router = express.Router();

// ── helpers ───────────────────────────────────────────────────────────────

// ZKTeco expects "YYYY-MM-DD HH:MM:SS" (space, not ISO T). Normalize both formats.
const fmtDt = (dt) => dt ? String(dt).replace('T', ' ').slice(0, 19) : '';

// Convert "HH:MM" to "HHMM" (4-digit, no colon) for AccTimeZone ADMS commands.
const toZkTime = (t) => (t || '00:00').replace(':', '').padStart(4, '0');

/**
 * Build DATA UPDATE AccTimeZone params from a zkteco_timezones row.
 * Protocol order: Sun Mon Tues Wed Thurs Fri Sat
 * Only Interval 1 (index 0) is used — the device command supports one slot per day.
 */
function buildAccTimeZoneParams(tz) {
  const s = typeof tz.schedule === 'string' ? JSON.parse(tz.schedule) : (tz.schedule || {});
  const st = (day, f) => toZkTime(s[day]?.[0]?.[f]);
  return [
    `UID=${tz.id}`,
    `SunStart=${st('Sun','s')}`,   `SunEnd=${st('Sun','e')}`,
    `MonStart=${st('Mon','s')}`,   `MonEnd=${st('Mon','e')}`,
    `TuesStart=${st('Tue','s')}`,  `TuesEnd=${st('Tue','e')}`,
    `WedStart=${st('Wed','s')}`,   `WedEnd=${st('Wed','e')}`,
    `ThursStart=${st('Thu','s')}`, `ThursEnd=${st('Thu','e')}`,
    `FriStart=${st('Fri','s')}`,   `FriEnd=${st('Fri','e')}`,
    `SatStart=${st('Sat','s')}`,   `SatEnd=${st('Sat','e')}`,
  ].join('\t');
}

/**
 * Build DATA UPDATE AccGroup params from a zkteco_access_levels row.
 *
 * TZ here is NOT the 16-char bitmask used by USERINFO's per-user TZ field —
 * that's a different field on a different command. Per Push Protocol
 * §12.1.1.14, AccGroup's TZ holds up to THREE literal AccTimeZone UIDs,
 * semicolon-separated, one per "time period" slot: "TZ=1;0;0" = time period 1
 * uses TimeZone UID 1, periods 2 and 3 unused (0). An earlier bug here sent
 * the USERINFO-style 16-char bitmask instead (e.g. "1000000000000000" for
 * UID 1) — devices mis-parsed that as a single huge/garbage number (seen on
 * a device's own menu as "Time period 1 = 4096" for Access Group), so no
 * real time window was ever registered and punches were rejected with
 * "Invalid time period".
 *
 * A person only ever holds ONE Grp per Area (zkteco_person_access is unique on
 * employee+area), so two Shift-Group levels sharing an Area (e.g. a Morning-in
 * window + an Evening-out window, both at the same site) can't both be
 * assigned to the same person as separate rows — the second insert just
 * overwrites the first. Instead, when a level belongs to a Shift Group, its
 * AccGroup TZ slots are widened to include every timezone used by ANY level
 * in that group (up to 3), so assigning a person to just one of them already
 * grants every window the shift covers.
 */
async function buildAccGroupParams(level) {
  // Disabled levels contribute no time window — a level with active=false
  // never grants access, regardless of which sibling in its Shift Group
  // triggered this push. Computing from the whole group's active members
  // (not just `level` itself) keeps the result identical no matter which
  // member's edit/save fired the push, so pushing siblings in any order
  // can't race and overwrite each other with conflicting masks.
  let tzIds;
  if (level.group_id) {
    const { rows } = await pool.query(
      `SELECT timezone_id FROM zkteco_access_levels WHERE group_id=$1 AND timezone_id IS NOT NULL AND active=TRUE`,
      [level.group_id]
    );
    tzIds = rows.map(r => r.timezone_id);
  } else {
    // No Time Zone explicitly picked on this level → fall back to "24-Hour
    // Accessible" by NAME, not a hardcoded id. An earlier version hardcoded
    // `|| 1` here, which only ever worked by coincidence (because that
    // timezone happened to have id=1 in this install) — anywhere "24-Hour
    // Accessible" has a different id, that would have silently granted the
    // WRONG time window to every level left without one.
    tzIds = level.active ? [level.timezone_id || await getDefaultTimezoneId()] : [];
  }
  if (tzIds.length > 3) {
    console.warn(`[ZK] Access Level ${level.id} ("${level.name}") resolves to ${tzIds.length} timezones but AccGroup only supports 3 time periods — using the first 3, dropping UID(s) ${tzIds.slice(3).join(',')}`);
  }
  const tz = `${tzIds[0] || 0};${tzIds[1] || 0};${tzIds[2] || 0}`;
  const groupId = await resolveAccGroupId(level);
  // Verify: group verification mode (Push Protocol Appendix 7), admin-configurable per
  // level — default 0 (automatic: any enrolled fingerprint/face/card/password).
  // ValidHoliday: whether this group's TZ windows still apply on a configured Holiday
  // (zkteco_acc_holidays) — default 0 (no), matching the protocol's own default, but a
  // level can opt in (e.g. Security/IT needing access even on holidays).
  const verify = level.verify_mode ?? 0;
  const validHoliday = level.valid_holiday ? 1 : 0;
  return `ID=${groupId}\tVerify=${verify}\tValidHoliday=${validHoliday}\tTZ=${tz}`;
}

/** Resolve the literal AccGroup number ("Grp" on USERINFO / "ID" on AccGroup) for an
 * Access Level row — its own explicit override, else its Shift Group's override, else
 * its own internal id (the original, implicit behavior). Lets an admin pin the actual
 * device-side group number instead of it being silently whatever the DB auto-assigned. */
async function resolveAccGroupId(level) {
  if (!level) return null;
  if (level.access_group_id) return level.access_group_id;
  if (level.group_id) {
    const { rows } = await pool.query(
      `SELECT access_group_id FROM zkteco_access_level_groups WHERE id=$1`, [level.group_id]
    );
    if (rows[0]?.access_group_id) return rows[0].access_group_id;
  }
  return level.id;
}

/** Push AccTimeZone command for one timezone to ALL active devices. */
async function pushAccTimeZoneToAllDevices(tzRow) {
  const { rows: devices } = await pool.query(
    `SELECT serial_number FROM zkteco_devices WHERE active=TRUE AND serial_number IS NOT NULL`
  );
  const params = buildAccTimeZoneParams(tzRow);
  for (const d of devices) {
    await queueCommand(d.serial_number, 'DATA UPDATE AccTimeZone', params);
  }
  return devices.length;
}

/** Push AccGroup command for one access level to ALL active devices. */
async function pushAccGroupToAllDevices(levelRow) {
  const { rows: devices } = await pool.query(
    `SELECT serial_number FROM zkteco_devices WHERE active=TRUE AND serial_number IS NOT NULL`
  );
  const params = await buildAccGroupParams(levelRow);
  for (const d of devices) {
    await queueCommand(d.serial_number, 'DATA UPDATE AccGroup', params);
  }
  return devices.length;
}

// Build the standard DATA UPDATE USERINFO param string.
// Official format (ZKTeco Attendance PUSH Protocol 2025-04-29, §12.1.1.1):
// PIN\tName\tPri\tPasswd\tCard\tGrp\tTZ\tVerify\t...\tExpires\tStartDatetime\tEndDatetime
// TZ must be a 16-char bitmask, not a plain integer — "0000000000000000" means
// "use the group's time period" (i.e. defer to Grp's Access Group config).
// Sending TZ=1 (an earlier bug) is not a valid bitmask and was silently
// mishandled by stricter firmware (e.g. SenseFace) even though lenient
// firmware (K40 Pro) tolerated it.
// date separator MUST be space not T — devices reject ISO format.
//
// Grp MUST reflect the person's actual assigned Access Level (zkteco_access_levels.id) —
// hardcoding Grp=1 (an earlier bug) meant the device enforced whatever AccGroup
// happened to be pushed under ID=1 for EVERY user regardless of what was picked
// in the "Access Level" UI, since the per-user Grp field never actually changed.
//
// Expires modes (device-specific spec from ZKTeco support for our device model —
// requires Expires/VaildCount to already be added to the device's tabledesc.xml,
// and the main switch UserValidTimeFun=1; NOT part of the generic Push Protocol doc):
//   0 = no expiry
//   1 = date range only            (StartDatetime/EndDatetime)
//   2 = use-count only             (VaildCount — device firmware's own spelling)
//   3 = date range AND use-count   (StartDatetime/EndDatetime + VaildCount)
function buildUserInfoParams({ pin, name='', privilege=0, passwd='', card='', grp=1,
  expires=0, startDatetime='2000-01-01 00:00:00', endDatetime='2099-12-31 23:59:00', validCount=null }) {
  const sd = fmtDt(startDatetime) || '2000-01-01 00:00:00';
  const ed = fmtDt(endDatetime)   || '2099-12-31 23:59:00';
  let params = `PIN=${pin}\tName=${name}\tPri=${privilege}\tPasswd=${passwd}\tCard=${card}\tGrp=${grp}\tTZ=0000000000000000\tVerify=0\tExpires=${expires}\tStartDatetime=${sd}\tEndDatetime=${ed}`;
  if ((expires === 2 || expires === 3) && validCount != null) params += `\tVaildCount=${validCount}`;
  return params;
}

/** The "24-Hour Accessible" seeded timezone's id — resolved by name, not hardcoded,
 * since the literal id depends on seed order and must never be assumed. */
async function getDefaultTimezoneId() {
  const { rows } = await pool.query(`SELECT id FROM zkteco_timezones WHERE name=$1 LIMIT 1`, ['24-Hour Accessible']);
  return rows[0]?.id || null;
}

/** Lazily creates (once) a baseline "24-Hour Accessible" Access Level pointing at
 * the seeded "24-Hour Accessible" timezone, for people with no Access Level
 * assigned. Found by the is_system flag, not by name — an earlier version matched
 * on the literal name 'Unrestricted (24h)', which silently created a DUPLICATE
 * the moment an admin renamed it (since the old name would never match again).
 * Pinned to device-side AccGroup #1, fixed and not admin-editable, so it's always
 * a known, predictable number rather than whatever id this row happens to have. */
async function getOrCreateUnrestrictedLevel() {
  const { rows } = await pool.query(`SELECT * FROM zkteco_access_levels WHERE is_system=TRUE LIMIT 1`);
  const defaultTzId = await getDefaultTimezoneId();
  if (rows[0]) {
    // Self-heal: this row can end up with no Time Zone or a stray AccGroup id
    // (e.g. created before "24-Hour Accessible" existed) — without this it
    // silently fell back to hardcoded/auto-resolved values elsewhere instead
    // of staying pinned to 24-Hour Accessible / AccGroup #1.
    if ((!rows[0].timezone_id && defaultTzId) || rows[0].access_group_id !== 1) {
      const { rows: fixed } = await pool.query(
        `UPDATE zkteco_access_levels SET timezone_id=COALESCE(timezone_id,$1), access_group_id=1 WHERE id=$2 RETURNING *`,
        [defaultTzId, rows[0].id]
      );
      await pushAccGroupToAllDevices(fixed[0]);
      return fixed[0].id;
    }
    return rows[0].id;
  }
  const { rows: created } = await pool.query(
    `INSERT INTO zkteco_access_levels (name, timezone_id, remarks, is_system, access_group_id) VALUES ($1,$2,$3,TRUE,1) RETURNING *`,
    ['24-Hour Accessible', defaultTzId, 'Default — assigned when no Access Level is set']
  );
  await pushAccGroupToAllDevices(created[0]);
  return created[0].id;
}

/** Resolve the Access Group (Grp) a given employee should be pushed with —
 * their assigned Access Level if any, else the default unrestricted level.
 *
 * A person can be tracked under several Access Levels at once (rosters/personnel
 * counts), but the device can only ever enforce ONE Grp — so when someone holds
 * more than one, this picks whichever was assigned MOST RECENTLY (highest row id).
 * The others stay visible in personnel lists/counts but don't affect the device. */
async function resolveGrpForEmployee(employeeId) {
  let levelId;
  if (employeeId) {
    const { rows } = await pool.query(
      `SELECT access_level_id FROM zkteco_person_access WHERE employee_id=$1 AND access_level_id IS NOT NULL ORDER BY id DESC LIMIT 1`,
      [employeeId]
    );
    levelId = rows[0]?.access_level_id;
  }
  if (!levelId) levelId = await getOrCreateUnrestrictedLevel();
  const { rows: [level] } = await pool.query('SELECT * FROM zkteco_access_levels WHERE id=$1', [levelId]);
  return level ? resolveAccGroupId(level) : levelId;
}

async function getSnById(id) {
  const { rows } = await pool.query('SELECT serial_number FROM zkteco_devices WHERE id=$1', [id]);
  if (!rows[0]) throw Object.assign(new Error('Device not found'), { status:404 });
  if (!rows[0].serial_number) throw Object.assign(new Error('Device has no serial number yet'), { status:400 });
  return rows[0].serial_number;
}

/**
 * Push all users in an area (with their stored FP templates) to a specific device.
 * Called when: (a) device is assigned to an area, (b) manual "Sync Area" trigger.
 */
async function syncAreaToDevice(areaId, targetSn) {
  // Staff whose Validity / Expiry has run out stay off the device (see
  // enforceAccessValidity) — don't push them back in through an area sync.
  const { rows: users } = await pool.query(
    `SELECT zu.* FROM zkteco_users zu
     WHERE zu.area_id=$1
       AND NOT EXISTS (SELECT 1 FROM users e WHERE e.device_id = zu.pin AND e.access_blocked = TRUE)`, [areaId]
  );
  let cmdCount = 0;
  for (const u of users) {
    // Push user record — each person keeps their own assigned Access Level
    const grp = await resolveGrpForEmployee(u.employee_id);
    const uParams = buildUserInfoParams({ pin:u.pin, name:u.name, privilege:u.privilege||0, card:u.card_no||'', grp });
    await queueCommand(targetSn, 'DATA UPDATE USERINFO', uParams);
    cmdCount++;
    // Push fingerprint templates stored for this user (any device_sn)
    const { rows: fps } = await pool.query(
      `SELECT * FROM zkteco_fingerprints WHERE pin=$1 AND template_data IS NOT NULL ORDER BY finger_id`,
      [u.pin]
    );
    for (const fp of fps) {
      const fpParams = `PIN=${fp.pin}\tFID=${fp.finger_id}\tSize=${fp.template_size}\tValid=${fp.valid||1}\tTMP=${fp.template_data}`;
      await queueCommand(targetSn, 'DATA UPDATE FINGERTMP', fpParams);
      cmdCount++;
    }
    // Push face templates stored for this user (any device_sn) — mirrors the
    // fingerprint block above; added alongside zkteco_face_templates itself.
    const { rows: faceTmps } = await pool.query(
      `SELECT * FROM zkteco_face_templates WHERE pin=$1 AND template_data IS NOT NULL ORDER BY face_id`,
      [u.pin]
    );
    for (const face of faceTmps) {
      await pushFaceTemplateToDevice(targetSn, face.pin, face.face_id, face.template_size, face.valid || 1, face.template_data);
      cmdCount++;
    }
    // Same reason as pushOneUserToDevice: the target device applies these
    // commands fine but doesn't reliably echo them back as an OPERLOG report,
    // so without this the target's zkteco_users/zkteco_fingerprints (and the
    // Devices grid's DB count) never catch up even though the push landed.
    // No face photo here — unlike pushOneUserToDevice, this function never
    // queues one, so recording one locally would claim data that was never
    // actually pushed to this target.
    await recordPushedUserLocally(targetSn,
      { pin: u.pin, name: u.name, privilege: u.privilege, cardNo: u.card_no, employeeId: u.employee_id },
      fps);
  }
  console.log(`[ZK Area] syncAreaToDevice: area=${areaId} → device=${targetSn} — ${cmdCount} commands`);
  return { cmdCount, userCount: users.length };
}

/**
 * Copy one staff member's user record + fingerprint templates + face photo
 * from one specific device to one specific target device — unlike
 * syncAreaToDevice/pushUserToAreaDevices above, this isn't Area-scoped and
 * only ever touches the one device requested, for a single manually-picked
 * staff member (Settings → Attendance Device → Fingerprints tab → "Copy to
 * device" per row).
 */
async function pushOneUserToDevice(sourceSn, targetSn, pin) {
  const { rows: [u] } = await pool.query(
    'SELECT * FROM zkteco_users WHERE device_sn=$1 AND pin=$2', [sourceSn, pin]
  );
  if (!u) throw Object.assign(new Error('Staff not found on source device'), { status: 404 });

  const grp = await resolveGrpForEmployee(u.employee_id);
  const uParams = buildUserInfoParams({ pin: u.pin, name: u.name || '', privilege: u.privilege || 0, card: u.card_no || '', grp });
  await queueCommand(targetSn, 'DATA UPDATE USERINFO', uParams);

  const { rows: fps } = await pool.query(
    `SELECT * FROM zkteco_fingerprints WHERE device_sn=$1 AND pin=$2 AND template_data IS NOT NULL ORDER BY finger_id`,
    [sourceSn, pin]
  );
  for (const fp of fps) {
    const fpParams = `PIN=${fp.pin}\tFID=${fp.finger_id}\tSize=${fp.template_size}\tValid=${fp.valid||1}\tTMP=${fp.template_data}`;
    await queueCommand(targetSn, 'DATA UPDATE FINGERTMP', fpParams);
  }

  let facePushed = false;
  if (u.face_photo) {
    await pushBioPhotoToDevice(targetSn, pin, u.face_photo);
    facePushed = true;
  }

  // The device applies these commands fine on its own (confirmed via its
  // own CHECK-reported counts), but doesn't reliably echo a commanded write
  // back as an OPERLOG report — without this, the target's local
  // zkteco_users/zkteco_fingerprints rows never get created, so the
  // Devices grid's Users/Finger/Face/Card columns stay stuck at their old
  // counts forever even though the real biometric data landed correctly.
  await recordPushedUserLocally(targetSn,
    { pin: u.pin, name: u.name, privilege: u.privilege, cardNo: u.card_no, employeeId: u.employee_id, facePhoto: u.face_photo },
    fps);

  console.log(`[ZK] pushOneUserToDevice: PIN=${pin} ${sourceSn} → ${targetSn} (${fps.length} fingerprint(s), face=${facePushed})`);
  return { fingerprintCount: fps.length, facePushed };
}

/**
 * Push a single user (+ their FP templates) to all active devices in an area.
 * Called when: a user is uploaded to any device in the area.
 */
async function pushUserToAreaDevices(areaId, pin, name, privilege, cardNo, excludeSn, grp, validity = {}) {
  const { rows: devices } = await pool.query(
    `SELECT serial_number FROM zkteco_devices
     WHERE area_id=$1 AND serial_number IS NOT NULL AND active=TRUE`,
    [areaId]
  );
  const { rows: fps } = await pool.query(
    `SELECT * FROM zkteco_fingerprints WHERE pin=$1 AND template_data IS NOT NULL ORDER BY finger_id`,
    [pin]
  );
  // For the local bookkeeping mirror below — employee_id/face_photo aren't
  // among this function's own params, but the origin device's row (already
  // written by the caller before this cascade runs) has them.
  const { rows: originRows } = await pool.query(
    'SELECT employee_id, face_photo FROM zkteco_users WHERE device_sn=$1 AND pin=$2',
    [excludeSn, pin]
  );
  const origin = originRows[0] || {};
  let pushed = 0;
  for (const d of devices) {
    if (d.serial_number === excludeSn) continue; // skip the origin device (already done)
    // Forward expires/startDatetime/endDatetime too — without this, cascading to
    // sibling devices in the same Area silently reset them to "no expiry",
    // racing against (and sometimes clobbering) the validity command just sent
    // directly to those same devices when more than one was selected at once.
    const uParams = buildUserInfoParams({ pin, name:name||'', privilege:privilege||0, card:cardNo||'', grp, ...validity });
    await queueCommand(d.serial_number, 'DATA UPDATE USERINFO', uParams);
    for (const fp of fps) {
      const fpParams = `PIN=${fp.pin}\tFID=${fp.finger_id}\tSize=${fp.template_size}\tValid=${fp.valid||1}\tTMP=${fp.template_data}`;
      await queueCommand(d.serial_number, 'DATA UPDATE FINGERTMP', fpParams);
    }
    // See recordPushedUserLocally's own comment — a commanded write isn't
    // reliably echoed back, so this device's local rows never get created
    // (and its Users/Finger/Face/Card columns stay stuck) without this.
    await recordPushedUserLocally(d.serial_number,
      { pin, name, privilege, cardNo, employeeId: origin.employee_id, facePhoto: origin.face_photo },
      fps);
    pushed++;
  }
  console.log(`[ZK Area] pushUserToAreaDevices: PIN=${pin} pushed to ${pushed} area devices`);
  return pushed;
}

/**
 * Delete a user from all active devices in an area.
 * Called when: a user is deleted from any device in the area.
 */
async function deleteUserFromAreaDevices(areaId, pin, excludeSn) {
  const { rows: devices } = await pool.query(
    `SELECT serial_number FROM zkteco_devices
     WHERE area_id=$1 AND serial_number IS NOT NULL AND active=TRUE`,
    [areaId]
  );
  let deleted = 0;
  for (const d of devices) {
    if (d.serial_number === excludeSn) continue;
    await queueCommand(d.serial_number, 'DATA DELETE USERINFO', `PIN=${pin}`);
    deleted++;
  }
  console.log(`[ZK Area] deleteUserFromAreaDevices: PIN=${pin} deleted from ${deleted} area devices`);
  return deleted;
}

/** Refuse to take a new sample for someone whose Validity / Expiry has run out. */
async function assertNotExpired(pin) {
  const { rows: [emp] } = await pool.query(`SELECT id, access_expiry_mode FROM users WHERE device_id=$1`, [String(pin)]);
  if (emp && Number(emp.access_expiry_mode) > 0 && !(await checkValidityWindow(emp.id, new Date()))) {
    throw Object.assign(new Error('This staff member\'s Validity / Expiry has run out — extend the date (or set No Expiry) before taking a new sample.'), { status: 409 });
  }
}

/**
 * Makes the Validity / Expiry setting actually bite on the device.
 *
 * The Expires/EndDatetime sent with USERINFO is only honoured by some
 * firmwares (others keep verifying an expired person and just push the punch),
 * and nothing ever re-checked it once the end date passed. So, like
 * ehajiriLite: once a staff member's validity has run out (end date passed, or
 * use-count exhausted) they are taken OFF every device they are on — user and
 * samples deleted there, templates archived (kept) in the DB — and when the
 * expiry is extended or removed they are put back from those archived copies,
 * no re-scan needed. users.access_blocked remembers which state they are in.
 *
 * Runs on a timer (so a date passing takes effect by itself) and right after
 * any validity change is saved. Pass `onlyPin` to limit it to one staff.
 */
export async function enforceAccessValidity(onlyPin = null) {
  const { rows: staff } = await pool.query(
    `SELECT id, device_id, full_name, access_blocked, access_expiry_mode,
            access_valid_from, access_valid_to, access_valid_count
     FROM users
     WHERE device_id IS NOT NULL AND device_id <> ''
       AND (access_expiry_mode > 0 OR access_blocked = TRUE)
       ${onlyPin ? 'AND device_id = $1' : ''}`,
    onlyPin ? [String(onlyPin)] : []
  );

  let blocked = 0, restored = 0;
  for (const s of staff) {
    try {
      const pin   = s.device_id;
      const valid = await checkValidityWindow(s.id, new Date());

      if (!valid) {
        // Live (non-archived) templates still sitting for this PIN — on first
        // block that's all of them; on later passes it's a walk-up enrolment
        // done while expired, which must not stay on the device either.
        const { rows: live } = await pool.query(
          `SELECT DISTINCT device_sn FROM zkteco_fingerprints WHERE pin=$1 AND archived_at IS NULL AND template_data IS NOT NULL`,
          [pin]
        );
        let targets = live.map(r => r.device_sn);
        if (!s.access_blocked) {
          const { rows: known } = await pool.query(
            `SELECT DISTINCT d.serial_number AS device_sn FROM zkteco_users u
             JOIN zkteco_devices d ON d.serial_number = u.device_sn
             WHERE u.pin=$1 AND d.serial_number IS NOT NULL`,
            [pin]
          );
          targets = [...new Set([...targets, ...known.map(r => r.device_sn)])];
        }
        if (targets.length) {
          await pool.query(
            `UPDATE zkteco_fingerprints SET archived_at=NOW() WHERE pin=$1 AND archived_at IS NULL`, [pin]);
          for (const sn of targets) {
            await queueCommand(sn, 'DATA DELETE USERINFO', `PIN=${pin}`);
          }
          console.log(`[ZK Validity] PIN=${pin} (${s.full_name}) expired — removed from ${targets.length} device(s)`);
        }
        if (!s.access_blocked) {
          await pool.query(`UPDATE users SET access_blocked=TRUE WHERE id=$1`, [s.id]);
          blocked++;
        }
        continue;
      }

      if (!s.access_blocked) continue;

      // Valid again (extended / switched to No Expiry) → put back.
      const mode = Number(s.access_expiry_mode) || 0;
      const usesDate  = mode === 1 || mode === 3;
      const usesCount = mode === 2 || mode === 3;
      const validity = {
        expires: mode,
        startDatetime: usesDate && s.access_valid_from ? String(s.access_valid_from).slice(0, 10) + ' 00:00:00' : '2000-01-01 00:00:00',
        endDatetime:   usesDate && s.access_valid_to   ? String(s.access_valid_to).slice(0, 10)   + ' 23:59:00' : '2099-12-31 23:59:00',
        validCount: usesCount ? s.access_valid_count : null,
      };
      const grp = await resolveGrpForEmployee(s.id);
      const { rows: archived } = await pool.query(
        `SELECT device_sn, finger_id, template_size, valid, template_data FROM zkteco_fingerprints
         WHERE pin=$1 AND archived_at IS NOT NULL AND template_data IS NOT NULL ORDER BY finger_id`, [pin]);
      const { rows: faces } = await pool.query(
        `SELECT * FROM zkteco_face_templates WHERE pin=$1 AND template_data IS NOT NULL ORDER BY face_id`, [pin]);
      const { rows: devUsers } = await pool.query(
        `SELECT u.device_sn, u.name, u.privilege, u.card_no, u.face_photo FROM zkteco_users u
         JOIN zkteco_devices d ON d.serial_number = u.device_sn AND d.active = TRUE
         WHERE u.pin=$1`, [pin]);

      for (const du of devUsers) {
        await queueCommand(du.device_sn, 'DATA UPDATE USERINFO', buildUserInfoParams({
          pin, name: du.name || s.full_name || '', privilege: du.privilege || 0, card: du.card_no || '', grp, ...validity,
        }));
        // Prefer this device's own archived copy; fall back to any device's.
        const own = archived.filter(f => f.device_sn === du.device_sn);
        const fps = own.length ? own : archived.filter((f, i, a) => a.findIndex(x => x.finger_id === f.finger_id) === i);
        for (const fp of fps) {
          const binarySize = Buffer.byteLength(fp.template_data, 'base64');
          await queueCommand(du.device_sn, 'DATA UPDATE FINGERTMP',
            `PIN=${pin}\tFID=${fp.finger_id}\tSize=${binarySize}\tValid=${fp.valid || 1}\tTMP=${fp.template_data}`);
        }
        for (const face of faces) {
          await pushFaceTemplateToDevice(du.device_sn, face.pin, face.face_id, face.template_size, face.valid || 1, face.template_data);
        }
        if (du.face_photo) await pushBioPhotoToDevice(du.device_sn, pin, du.face_photo);
      }
      await pool.query(`UPDATE zkteco_fingerprints SET archived_at=NULL WHERE pin=$1 AND archived_at IS NOT NULL`, [pin]);
      await pool.query(`UPDATE users SET access_blocked=FALSE WHERE id=$1`, [s.id]);
      restored++;
      console.log(`[ZK Validity] PIN=${pin} (${s.full_name}) valid again — restored to ${devUsers.length} device(s)`);
    } catch (err) {
      console.error(`[ZK Validity] PIN=${s.device_id} failed:`, err.message);
    }
  }
  return { checked: staff.length, blocked, restored };
}

// ═══════════════════════════════════════════════════════
//  DEVICES
// ═══════════════════════════════════════════════════════

router.get('/devices', async (_req, res) => {
  try {
    // total_logs/actual_user_count used to come from COUNT(DISTINCT ...) over
    // two independent LEFT JOINs (attendance_logs, users) on the same device
    // row — classic fan-out: with N logs and M device-users for one device,
    // that's N*M intermediate rows before GROUP BY/DISTINCT can collapse them
    // back down. Fine at small volume, but a device with 34k+ logs and ~200
    // enrolled users produces ~7M intermediate rows and the query never
    // returns (verified: >2min hang vs 65ms once each count is pre-aggregated
    // in its own subquery before joining, so the join itself stays 1:1).
    // face_samples/card_samples/pin_samples come from zkteco_users directly,
    // but finger_samples deliberately does NOT read zkteco_users.fp_count —
    // that field is write-only from the device handshake and drifts out of
    // sync with reality. Real templates live in zkteco_fingerprints, so
    // finger_samples counts distinct enrolled PINs from there instead
    // (same fix as LicenseAdmin's tenantDeviceQuery.js — see its comment).
    const { rows } = await pool.query(`
      SELECT d.*,
             di.user_count,   di.fp_count,     di.face_count,  di.max_user,    di.max_fp,
             di.device_name AS info_device_name,
             di.firmware_ver AS info_firmware,
             di.platform     AS info_platform,
             di.updated_at   AS info_updated,
             COALESCE(lc.total_logs, 0)        AS total_logs,
             COALESCE(uc.actual_user_count, 0) AS actual_user_count,
             COALESCE(sc.face_samples, 0)   AS face_samples,
             COALESCE(sc.card_samples, 0)   AS card_samples,
             COALESCE(sc.pin_samples, 0)    AS pin_samples,
             COALESCE(fc.finger_samples, 0) AS finger_samples,
             za.id           AS area_id,
             za.name         AS area_name,
             za.code         AS area_code
      FROM   zkteco_devices d
      LEFT   JOIN zkteco_device_info di ON di.device_sn = d.serial_number
      LEFT   JOIN (SELECT device_sn, COUNT(*)::int AS total_logs
                   FROM zkteco_attendance_logs GROUP BY device_sn) lc
             ON lc.device_sn = d.serial_number
      LEFT   JOIN (SELECT device_sn, COUNT(*)::int AS actual_user_count
                   FROM zkteco_users GROUP BY device_sn) uc
             ON uc.device_sn = d.serial_number
      LEFT   JOIN (SELECT device_sn,
                          SUM(CASE WHEN face_photo IS NOT NULL THEN 1 ELSE 0 END)::int AS face_samples,
                          SUM(CASE WHEN card_no IS NOT NULL AND card_no NOT IN ('', '0') THEN 1 ELSE 0 END)::int AS card_samples,
                          SUM(CASE WHEN passwd IS NOT NULL AND passwd <> '' THEN 1 ELSE 0 END)::int AS pin_samples
                   FROM zkteco_users GROUP BY device_sn) sc
             ON sc.device_sn = d.serial_number
      LEFT   JOIN (SELECT device_sn, COUNT(DISTINCT pin)::int AS finger_samples
                   FROM zkteco_fingerprints GROUP BY device_sn) fc
             ON fc.device_sn = d.serial_number
      LEFT   JOIN zkteco_areas za ON za.id = d.area_id
      ORDER  BY d.created_at DESC
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Manual "Add Device" — Super Admin only (mirrors the Add Device button's
// visibility in ZKTecoDeviceSettings.jsx). Devices normally auto-register
// themselves on first ADMS contact (see routes/zkteco.js's upsertDevice);
// this route is only for hand-entering one ahead of time.
router.post('/devices', requireRole('superAdmin'), async (req, res) => {
  const { name, serialNumber, ipAddress, port, model, deviceType, location, communicationKey } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_devices (name,serial_number,ip_address,port,model,device_type,location,communication_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [name, serialNumber||null, ipAddress||null, port||4370, model||'Unknown', deviceType||'fingerprint', location||null, communicationKey||'0']
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code==='23505') return res.status(409).json({ error:'Serial number already exists' });
    res.status(500).json({ error: err.message });
  }
});

router.put('/devices/:id', async (req, res) => {
  const { name, location, communicationKey, active, timezoneOffset, areaId } = req.body;
  try {
    const current = await pool.query(
      'SELECT serial_number, timezone_offset, area_id FROM zkteco_devices WHERE id=$1',
      [req.params.id]
    );
    if (!current.rows[0]) return res.status(404).json({ error:'Device not found' });

    const newAreaId = areaId !== undefined ? (areaId ? parseInt(areaId) : null) : undefined;

    const { rows } = await pool.query(
      `UPDATE zkteco_devices SET
         name              = COALESCE($1, name),
         location          = COALESCE($2, location),
         communication_key = COALESCE($3, communication_key),
         active            = COALESCE($4, active),
         timezone_offset   = COALESCE($5, timezone_offset),
         area_id           = COALESCE($6, area_id)
       WHERE id=$7 RETURNING *`,
      [name, location, communicationKey, active,
       timezoneOffset ?? null,
       newAreaId ?? null,
       req.params.id]
    );

    const sn      = current.rows[0].serial_number;
    const oldTz   = current.rows[0].timezone_offset;
    const oldArea = current.rows[0].area_id;

    // Timezone change → RELOAD OPTIONS (device re-handshakes with new TimeZone=)
    if (sn && timezoneOffset !== undefined && parseInt(timezoneOffset) !== parseInt(oldTz)) {
      await queueCommand(sn, 'RELOAD OPTIONS');
      console.log(`[ZK API] Timezone changed ${sn}: ${oldTz}→${timezoneOffset}`);
    }

    // Area assignment/change → auto-sync all area users+FP templates to this device
    const finalArea = newAreaId ?? oldArea;
    if (sn && finalArea && finalArea !== oldArea && newAreaId !== undefined) {
      const result = await syncAreaToDevice(finalArea, sn);
      console.log(`[ZK API] Area set: ${sn} → area ${finalArea}, ${result.cmdCount} cmds for ${result.userCount} users`);
      return res.json({ ...rows[0], areaSyncQueued: result });
    }

    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/devices/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM zkteco_devices WHERE id=$1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error:'Device not found' });
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════════════════════════════════
//  DEVICE OPERATIONS — all queue ADMS commands
// ═══════════════════════════════════════════════════════

// ── Get device info (CHECK command) ──────────────────────────────────────
router.post('/devices/:id/get-info', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'CHECK');
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Get all enrolled users + biometric data ───────────────────────────────
// Order: CHECK (updates UserCount) → DATA QUERY USERINFO → RELOAD OPTIONS (FP templates via OPERLOG)
router.post('/devices/:id/get-users', async (req, res) => {
  try {
    const sn = await getSnById(req.params.id);
    await pool.query(`DELETE FROM zkteco_commands WHERE device_sn=$1 AND status='PENDING'`, [sn]);
    // CHECK → updates user_count / fp_count in zkteco_device_info
    const cmd0 = await queueCommand(sn, 'CHECK');
    // DATA QUERY USERINFO → device pushes USER rows (name, card, passwd, fp/face counts)
    const cmd1 = await queueCommand(sn, 'DATA QUERY USERINFO');
    // RELOAD OPTIONS → re-handshake with OPERLOGStamp=0 → device re-pushes FP templates
    const cmd2 = await queueCommand(sn, 'RELOAD OPTIONS');
    res.json({
      ok      : true,
      sn,
      commands: [cmd0.command_payload, cmd1.command_payload, cmd2.command_payload],
      note    : 'CHECK + DATA QUERY USERINFO + RELOAD OPTIONS queued — users + FP templates arrive via OPERLOG',
    });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Get All Logs — correct ADMS approach per guide ───────────────────────
router.post('/devices/:id/sync', async (req, res) => {
  try {
    const sn = await getSnById(req.params.id);
    await pool.query(`DELETE FROM zkteco_commands WHERE device_sn=$1 AND status='PENDING'`, [sn]);
    // Reset stamp → server will send ATTLOGStamp=None on next full handshake → device re-pushes
    // ALL records going forward. This alone depends on the device re-running its options=all
    // handshake (triggered by RELOAD OPTIONS), which some firmware delays/batches.
    await resetDeviceStamp(sn);
    const reloadCmd = await queueCommand(sn, 'RELOAD OPTIONS');
    // Also issue an explicit, deterministic full-range pull (DATA QUERY ATTLOG) so the
    // complete history is requested immediately instead of waiting on the passive
    // stamp/handshake path alone.
    // EndTime must be the device's own local wall-clock time (formatZkTime, same
    // helper SETTIME uses) — new Date().toISOString() is UTC. The device has no
    // idea an incoming EndTime is secretly UTC; it just compares it against its
    // own local clock. On this server (Asia/Kathmandu, UTC+5:45) that silently
    // undercut every "Get All Logs" pull's end of range by ~5h45m, so any
    // attendance from roughly the last 6 hours never came back no matter how
    // many times it was retried.
    const params  = `StartTime=2000-01-01 00:00:00\tEndTime=${formatZkTime()}`;
    const queryCmd = await queueCommand(sn, 'DATA QUERY ATTLOG', params);
    console.log(`[ZK API] Get All Logs: stamp=None + RELOAD OPTIONS + DATA QUERY ATTLOG (full range) queued for ${sn}`);
    res.json({
      ok     : true,
      sn,
      commands: [reloadCmd.command_payload, queryCmd.command_payload],
      message: 'Full history requested — RELOAD OPTIONS + DATA QUERY ATTLOG (2000-01-01 → now) queued (~30s)',
    });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Set device time ────────────────────────────────────────────────────────
// SETTIME directly sets the device RTC clock and is supported by ALL ZKTeco
// firmware versions.  "SET OPTION ServerLocalTime=" is informational only —
// it tells the device what the server clock says but does NOT set the device
// clock on most firmware, causing Return=-3 (CMD NOT SUPPORTED) silently.
router.post('/devices/:id/set-time', async (req, res) => {
  try {
    const sn      = await getSnById(req.params.id);
    const timeStr = req.body.time ? formatZkTime(new Date(req.body.time)) : formatZkTime();
    const cmd     = await queueCommand(sn, 'SETTIME', timeStr);
    res.json({ ok:true, sn, time:timeStr, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Upload user to device — correct USERINFO format per guide §3 ──────────
// Guide format: DATA UPDATE USERINFO PIN=X\tName=Y\tPri=Z\t...
// Includes expiry fields for subscription gating
// Upload user to this device AND cascade to all devices in the same area
router.post('/devices/:id/upload-user', canManageDevices, async (req, res) => {
  const { pin, name, privilege=0, card='', passwd='', expires=0,
          startDatetime='2000-01-01T00:00:00', endDatetime='2099-12-31T23:59:00', validCount=null } = req.body;
  if (!pin || !name) return res.status(400).json({ error:'pin and name are required' });
  try {
    const devRow = await pool.query(
      'SELECT serial_number, area_id FROM zkteco_devices WHERE id=$1', [req.params.id]
    );
    const sn     = devRow.rows[0]?.serial_number;
    const areaId = devRow.rows[0]?.area_id;
    if (!sn) throw Object.assign(new Error('Device has no serial number yet'), { status:400 });

    const { rows: [emp] } = await pool.query('SELECT id FROM users WHERE device_id=$1', [pin]);
    const grp = await resolveGrpForEmployee(emp?.id);

    const uParams = buildUserInfoParams({ pin, name, privilege, passwd, card, grp, expires, startDatetime, endDatetime, validCount });
    const cmd = await queueCommand(sn, 'DATA UPDATE USERINFO', uParams);

    // Persist validity server-side too — Expires/StartDatetime/EndDatetime/VaildCount sent
    // to the device above are firmware-dependent (some devices silently ignore them), so
    // PostVerifyData re-checks this independently on every real-time scan as a backstop,
    // including decrementing access_valid_count for the count-based modes (2/3).
    const usesDate  = expires === 1 || expires === 3;
    const usesCount = expires === 2 || expires === 3;
    await pool.query(
      `UPDATE users SET access_expires=$1, access_expiry_mode=$2, access_valid_from=$3, access_valid_to=$4, access_valid_count=$5 WHERE device_id=$6`,
      [expires > 0, expires,
       usesDate  ? String(startDatetime).slice(0,10) : null,
       usesDate  ? String(endDatetime).slice(0,10)   : null,
       usesCount ? validCount : null,
       pin]
    );

    // Record this user as belonging to this device (and area, if assigned) — an
    // upsert rather than UPDATE, so the row exists immediately regardless of
    // whether the device ever echoes back a USER row of its own. Devices that
    // never echo OPERLOG data left this row permanently missing, which meant
    // sync-names-to-devices (targets resolved via zkteco_users) and this same
    // area cascade could never find the employee at all — "no reachable
    // device" even though the device was online and had just accepted this
    // very command.
    await pool.query(
      `INSERT INTO zkteco_users (device_sn, pin, name, privilege, card_no, area_id, employee_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (device_sn, pin) DO UPDATE SET
         name        = EXCLUDED.name,
         privilege   = EXCLUDED.privilege,
         card_no     = EXCLUDED.card_no,
         area_id     = COALESCE(EXCLUDED.area_id, zkteco_users.area_id),
         employee_id = COALESCE(EXCLUDED.employee_id, zkteco_users.employee_id)`,
      [sn, pin, name, privilege, card, areaId || null, emp?.id || null]
    );

    let cascaded;
    if (areaId) {
      // Push to all other devices in the same area
      cascaded = await pushUserToAreaDevices(areaId, pin, name, privilege, card, sn, grp, { expires, startDatetime, endDatetime, validCount });
    }
    // Last, so it queues AFTER the user/templates above: an already-expired
    // validity takes them straight back off the device(s), and an extended /
    // removed one restores a person who was taken off earlier.
    await enforceAccessValidity(pin);
    res.json({ ok:true, sn, command:cmd.command_payload, ...(areaId ? { areaCascaded: cascaded } : {}) });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// Delete user from this device AND from ALL devices in the same area
router.post('/devices/:id/delete-user', canManageDevices, async (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error:'pin is required' });
  try {
    const devRow = await pool.query(
      'SELECT serial_number, area_id FROM zkteco_devices WHERE id=$1', [req.params.id]
    );
    const sn     = devRow.rows[0]?.serial_number;
    const areaId = devRow.rows[0]?.area_id;
    if (!sn) throw Object.assign(new Error('Device has no serial number yet'), { status:400 });

    const cmd = await queueCommand(sn, 'DATA DELETE USERINFO', `PIN=${pin}`);

    // Delete from all OTHER devices in the same area (area-only — not from unrelated devices)
    let areaDeleted = 0;
    if (areaId) {
      areaDeleted = await deleteUserFromAreaDevices(areaId, pin, sn);
    }

    // Archive (not delete) stored FP templates for this PIN on the affected
    // devices — autoRestoreTemplates() already filters out archived rows, so
    // this stops it re-pushing them after the device's next RESTART just like
    // a hard delete would, but keeps the template data around so a rejoining
    // staff member can be put back via /restore-user without re-scanning.
    const sns = [sn];
    if (areaId) {
      const { rows: sibs } = await pool.query(
        `SELECT serial_number FROM zkteco_devices WHERE area_id=$1 AND serial_number IS NOT NULL`, [areaId]);
      sibs.forEach(s => sns.push(s.serial_number));
    }
    await pool.query(
      `UPDATE zkteco_fingerprints SET archived_at=NOW() WHERE pin=$1 AND device_sn = ANY($2) AND archived_at IS NULL`,
      [pin, sns]
    );

    res.json({ ok:true, sn, command:cmd.command_payload, areaDeletedFrom:areaDeleted });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Restore a previously-deleted user + their fingerprint backup ─────────
// Undoes /delete-user's archive step: re-pushes DATA UPDATE USERINFO (so the
// device recognizes the PIN again) then DATA UPDATE FINGERTMP for every
// archived template still on file, and un-archives them — no re-scan needed.
// Typical use: a resigned staff member was deleted from the device, then
// rejoins later and their status flips back to Working.
router.post('/devices/:id/restore-user', canManageDevices, async (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error:'pin is required' });
  try {
    const sn = await getSnById(req.params.id);

    const { rows: archived } = await pool.query(
      `SELECT finger_id, template_size, valid, template_data
       FROM zkteco_fingerprints
       WHERE device_sn=$1 AND pin=$2 AND archived_at IS NOT NULL AND template_data IS NOT NULL`,
      [sn, pin]
    );
    if (!archived.length) {
      return res.status(404).json({ error: 'No backed-up fingerprint found for this PIN on this device — they will need to re-enroll.' });
    }

    // Last-known name/privilege/card for this exact PIN+device, if that row
    // is still around; otherwise fall back to the staff's current name in
    // eHajiri (e.g. the Device Users row itself was also cleaned up since).
    const { rows: [zu] }  = await pool.query(
      `SELECT name, privilege, card_no FROM zkteco_users WHERE device_sn=$1 AND pin=$2`, [sn, pin]);
    const { rows: [emp] } = await pool.query(`SELECT id, full_name FROM users WHERE device_id=$1`, [pin]);
    const grp = await resolveGrpForEmployee(emp?.id);

    const uParams = buildUserInfoParams({
      pin, name: zu?.name || emp?.full_name || '', privilege: zu?.privilege || 0, card: zu?.card_no || '', grp,
    });
    await queueCommand(sn, 'DATA UPDATE USERINFO', uParams);

    for (const fp of archived) {
      const binarySize = fp.template_data ? Buffer.byteLength(fp.template_data, 'base64') : fp.template_size;
      await queueCommand(sn, 'DATA UPDATE FINGERTMP',
        `PIN=${pin}\tFID=${fp.finger_id}\tSize=${binarySize}\tValid=${fp.valid||1}\tTMP=${fp.template_data}`);
    }

    await pool.query(
      `UPDATE zkteco_fingerprints SET archived_at=NULL WHERE device_sn=$1 AND pin=$2 AND archived_at IS NOT NULL`,
      [sn, pin]
    );

    res.json({ ok:true, sn, restoredFingers: archived.length });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Manually trigger area sync for a device ───────────────────────────────
// Pushes all area users + FP templates to this device
router.post('/devices/:id/sync-area', async (req, res) => {
  try {
    const devRow = await pool.query(
      'SELECT serial_number, area_id FROM zkteco_devices WHERE id=$1', [req.params.id]
    );
    const sn     = devRow.rows[0]?.serial_number;
    const areaId = devRow.rows[0]?.area_id;
    if (!sn)     throw Object.assign(new Error('Device has no serial number yet'), { status:400 });
    if (!areaId) throw Object.assign(new Error('Device has no area assigned'), { status:400 });
    const result = await syncAreaToDevice(areaId, sn);
    res.json({ ok:true, sn, areaId, ...result });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// Copy one staff member's fingerprint(s) + face photo from device :sourceId
// onto device :targetId — see pushOneUserToDevice above.
router.post('/devices/:targetId/copy-user/:sourceId', canManageDevices, async (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error: 'pin is required' });
  try {
    const targetSn = await getSnById(req.params.targetId);
    const sourceSn = await getSnById(req.params.sourceId);
    if (targetSn === sourceSn) return res.status(400).json({ error: 'Source and target device are the same' });
    const result = await pushOneUserToDevice(sourceSn, targetSn, pin);
    res.json({ ok: true, sourceSn, targetSn, pin, ...result });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Bulk version of copy-user above — one or more staff at once, with an
// optional "delete from source after a successful copy" mode for moving
// staff to a replacement device instead of just cloning them onto it.
router.post('/devices/:targetId/copy-users/:sourceId', canManageDevices, async (req, res) => {
  const { pins, deleteAfter } = req.body;
  if (!Array.isArray(pins) || !pins.length) return res.status(400).json({ error: 'pins[] is required' });
  try {
    const targetSn = await getSnById(req.params.targetId);
    const sourceSn = await getSnById(req.params.sourceId);
    if (targetSn === sourceSn) return res.status(400).json({ error: 'Source and target device are the same' });

    const results = [];
    for (const pin of pins) {
      try {
        const r = await pushOneUserToDevice(sourceSn, targetSn, pin);
        let deleted = false;
        if (deleteAfter) {
          // Deliberately NOT the /delete-user route (below) — that one also
          // cascades to every other device sharing the source's Area, which
          // is correct for its own "remove this person everywhere" use case
          // but wrong here: this is a scoped device-A → device-B move, not
          // an area-wide purge. deleteUserFromDevice only touches sourceSn.
          await deleteUserFromDevice(sourceSn, pin);
          await pool.query('DELETE FROM zkteco_users WHERE device_sn=$1 AND pin=$2', [sourceSn, pin]);
          deleted = true;
        }
        results.push({ pin, ok: true, ...r, deleted });
      } catch (err) {
        // A copy failure for this one PIN must not delete them from source —
        // each staff member's copy-then-delete is independent, not all-or-nothing.
        results.push({ pin, ok: false, error: err.message });
      }
    }
    res.json({ ok: true, sourceSn, targetSn, results });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ── Enroll fingerprint — protocol format: ENROLL_FP PIN=X\tFID=Y\tRETRY=1\tOVERWRITE=1
// RETRY defaults to 1 (single scan per click) — on this hardware, RETRY=3
// wasn't "3 presses then done": the device restarted its own multi-press
// capture cycle per retry, so admins saw up to ~12 fingerprint prompts and a
// ~2min wait from a single "Enroll FP" click. Lower RETRY trades away the
// device's own on-device retry margin (a failed scan now just errors out
// instead of the device trying again) for a fast, single-prompt enroll.
router.post('/devices/:id/enroll-fp', canManageDevices, async (req, res) => {
  const { pin, fingerId=0, retry=1, overwrite=1 } = req.body;
  if (!pin) return res.status(400).json({ error:'pin is required' });
  try {
    await assertNotExpired(pin);
    const sn     = await getSnById(req.params.id);
    // A user clicking "Enroll FP" again before the device has actually polled
    // and attempted the previous request just piles up duplicate commands
    // (each 30-60s+ apart, one per device poll) — clear any of THIS user's
    // still-unsent enroll-fp attempts on this device first, same pattern
    // /get-users and /sync already use.
    await pool.query(
      `DELETE FROM zkteco_commands WHERE device_sn=$1 AND status='PENDING' AND command_payload LIKE $2`,
      [sn, `%:ENROLL_FP PIN=${pin}%`]
    );
    const params = `PIN=${pin}\tFID=${fingerId}\tRETRY=${retry}\tOVERWRITE=${overwrite}`;
    const cmd    = await queueCommand(sn, 'ENROLL_FP', params);
    res.json({ ok:true, sn, id:cmd.id, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Enroll face ───────────────────────────────────────────────────────────
// Official format (Push Protocol 2025-04-29, §12.6.3):
//   ENROLL_BIO TYPE=%?\tPIN=%?\tCardNo=%?\tRETRY=%?\tOVERWRITE=%?
// TYPE=9 = "visible light face" (same Type=9 convention used by DATA UPDATE
// BIOPHOTO restore, see zktecoService.js). There is no Name field on this
// command — sending BioType=9/Name=... (an earlier bug) used a field name
// the protocol doesn't define, which the device rejected with Return=-1003.
router.post('/devices/:id/enroll-face', canManageDevices, async (req, res) => {
  const { pin, retry=3, overwrite=1 } = req.body;
  if (!pin) return res.status(400).json({ error:'pin is required' });
  try {
    await assertNotExpired(pin);
    const sn     = await getSnById(req.params.id);
    await pool.query(
      `DELETE FROM zkteco_commands WHERE device_sn=$1 AND status='PENDING' AND command_payload LIKE $2`,
      [sn, `%:ENROLL_BIO TYPE=9\tPIN=${pin}%`]
    );
    const params = `TYPE=9\tPIN=${pin}\tCardNo=\tRETRY=${retry}\tOVERWRITE=${overwrite}`;
    const cmd    = await queueCommand(sn, 'ENROLL_BIO', params);
    res.json({ ok:true, sn, id:cmd.id, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Cancel Alarm — Java: cancelAlarm(deviceSN) ───────────────────────────
router.post('/devices/:id/cancel-alarm', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await cancelAlarm(sn);
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Enroll Card — Java: enrollCard(deviceSN, userPin, retry) ──────────────
// Uses ENROLL_ID command (card enrollment on device)
router.post('/devices/:id/enroll-card', canManageDevices, async (req, res) => {
  const { pin, retry = 3 } = req.body;
  if (!pin) return res.status(400).json({ error:'pin is required' });
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await enrollCard(sn, pin, retry);
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Grant Access With Finger — Java: grantAccessWithFinger(...) ───────────
// Combines: DATA UPDATE USERINFO + DATA UPDATE FINGERTMP (if template stored)
router.post('/devices/:id/grant-access-with-finger', async (req, res) => {
  const { pin, name, cardNumber = '', fingerprintTemplate, fingerPrintId, templateSize } = req.body;
  if (!pin || !name) return res.status(400).json({ error:'pin and name are required' });
  try {
    const sn = await getSnById(req.params.id);
    await grantAccessWithFinger(sn, name, pin, cardNumber, fingerprintTemplate, fingerPrintId, templateSize);
    res.json({ ok:true, sn, message:`User ${name} (PIN:${pin}) + FP template queued on ${sn}` });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Unlock Door from Mobile App — Java: unlockDoorFromMobileApp(deviceSN) ─
router.post('/devices/:id/unlock-mobile', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await unlockDoor(sn);   // same AC_UNLOCK, tracked separately
    res.json({ ok:true, sn, command:cmd.command_payload, source:'mobile' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Restore fingerprint templates to device (after reboot) ───────────────
// Guide §6: DATA UPDATE FINGERTMP PIN=X\tFID=Y\tSize=Z\tValid=1\tTMP=<base64>
// Must be done on every handshake for devices that wipe templates on reboot
router.post('/devices/:id/restore-templates', async (req, res) => {
  try {
    const sn = await getSnById(req.params.id);
    // Find all stored templates with actual template data
    const { rows } = await pool.query(
      `SELECT pin, finger_id, template_size, valid, template_data
       FROM   zkteco_fingerprints
       WHERE  device_sn=$1 AND template_data IS NOT NULL
       ORDER  BY pin::int, finger_id`,
      [sn]
    );
    if (!rows.length) {
      return res.json({ ok:true, sn, queued:0, message:'No stored templates to restore' });
    }
    let queued = 0;
    for (const fp of rows) {
      // Guide §6: Size MUST be binary byte count — Buffer.byteLength(base64, 'base64')
      // Never use template_data.length (base64 char count ≠ binary byte count)
      const binarySize = Buffer.byteLength(fp.template_data, 'base64');
      const params = `PIN=${fp.pin}\tFID=${fp.finger_id}\tSize=${binarySize}\tValid=${fp.valid||1}\tTMP=${fp.template_data}`;
      await queueCommand(sn, 'DATA UPDATE FINGERTMP', params);
      queued++;
    }
    console.log(`[ZK API] Queued ${queued} template restore commands for ${sn}`);
    res.json({ ok:true, sn, queued });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Clear Admin privilege from device users ───────────────────────────────
// Two-stage: downgrade known DB admins immediately, then queue DATA QUERY
// USERINFO to catch any admin registered directly on the device.
// When users arrive via OPERLOG, clear_admin_pending flag triggers auto-downgrade.
router.post('/devices/:id/clear-admin', canManageDevices, async (req, res) => {
  const { pin } = req.body;        // optional: target specific PIN
  try {
    const sn = await getSnById(req.params.id);

    // Stage 1: downgrade any currently-known admin users in our DB
    let query, params;
    if (pin) {
      query  = 'SELECT * FROM zkteco_users WHERE device_sn=$1 AND pin=$2';
      params = [sn, pin];
    } else {
      query  = 'SELECT * FROM zkteco_users WHERE device_sn=$1 AND privilege >= 6';
      params = [sn];
    }
    const { rows } = await pool.query(query, params);
    let queued = 0;
    for (const u of rows) {
      const cmdParams = buildUserInfoParams({ pin:u.pin, name:u.name||'', privilege:0, card:u.card_no||'' });
      await queueCommand(sn, 'DATA UPDATE USERINFO', cmdParams);
      await pool.query('UPDATE zkteco_users SET privilege=0 WHERE device_sn=$1 AND pin=$2', [sn, u.pin]);
      queued++;
    }

    // Stage 2: sync fresh user list from device so any admin enrolled directly
    // on the device (not in our DB) gets discovered and auto-downgraded
    await queueCommand(sn, 'DATA QUERY USERINFO');
    if (!pin) {
      // Set flag — OPERLOG handler will auto-downgrade any Pri>=6 users that arrive
      await pool.query('UPDATE zkteco_devices SET clear_admin_pending=true WHERE serial_number=$1', [sn]);
    }

    console.log(`[ZK API] Clear admin: ${queued} known admins downgraded + user sync queued on ${sn}`);
    res.json({
      ok: true, sn, queued,
      users: rows.map(u => ({ pin: u.pin, name: u.name })),
      message: queued > 0
        ? `${queued} admin(s) downgraded. Syncing device users to catch any remaining admins...`
        : 'No admins in local DB — syncing users from device. Any device-side admins will be cleared automatically (~30s).',
    });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Delete face sample from device ─────────────────────────────────────────
// Official format (Push Protocol 2025-04-29, §12.1.2.3 / §12.1.2.7):
//   DATA DELETE FACE PIN=<pin>                — removes the matching biometric
//   DATA DELETE BIOPHOTO PIN=<pin> Type=9     — removes the visible-light comparison photo
// (BIOPHOTO uses a space between PIN and Type per the spec, unlike most commands' tabs.)
router.post('/devices/:id/delete-face', canManageDevices, async (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error:'pin is required' });
  try {
    const sn   = await getSnById(req.params.id);
    const cmd1 = await queueCommand(sn, 'DATA DELETE FACE', `PIN=${pin}`);
    const cmd2 = await queueCommand(sn, 'DATA DELETE BIOPHOTO', `PIN=${pin} Type=9`);
    await pool.query('UPDATE zkteco_users SET face_photo=NULL WHERE device_sn=$1 AND pin=$2', [sn, pin]);
    console.log(`[ZK API] Delete face PIN=${pin} on ${sn}`);
    res.json({ ok:true, sn, commands:[cmd1.command_payload, cmd2.command_payload] });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Upload a photo as a face sample ────────────────────────────────────────
// Accepts a data-URL or raw base64 JPEG, pushes it to the device as the
// visible-light comparison photo (Type=9) used for face matching.
router.post('/devices/:id/upload-face-photo', canManageDevices, async (req, res) => {
  const { pin, photo } = req.body;
  if (!pin || !photo) return res.status(400).json({ error:'pin and photo are required' });
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await pushBioPhotoToDevice(sn, pin, photo);
    const base64 = photo.includes(',') ? photo.split(',')[1] : photo;
    await pool.query('UPDATE zkteco_users SET face_photo=$1 WHERE device_sn=$2 AND pin=$3', [base64, sn, pin]);
    console.log(`[ZK API] Upload face photo PIN=${pin} on ${sn}`);
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Delete a single fingerprint slot from device ──────────────────────────
router.post('/devices/:id/delete-fp-slot', async (req, res) => {
  const { pin, fid } = req.body;
  if (!pin || fid == null) return res.status(400).json({ error:'pin and fid are required' });
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'DATA DELETE FINGERTMP', `PIN=${pin}\tFID=${fid}`);
    await pool.query('DELETE FROM zkteco_fingerprints WHERE device_sn=$1 AND pin=$2 AND finger_id=$3', [sn, pin, fid]);
    console.log(`[ZK API] Delete FP slot PIN=${pin} FID=${fid} on ${sn}`);
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── USB Upload — import attendance/user data from device USB export file ──
// ZKTeco devices can export data to USB as .dat files:
//   attlog.dat  : PIN\tDateTime\tVerify\tInOut\tWorkCode\n  (attendance records)
//   user.dat    : PIN\tName\tPri\tPasswd\tCard\tGrp\tTZs\tVerify\n  (user records)
//   oplog.dat   : operation logs (fingerprint enrollments etc.)
// Frontend reads file content and sends as { fileName, content } JSON.
const usbUploadHandler = async (req, res) => {
  const { fileName = '', content = '' } = req.body;
  if (!content) return res.status(400).json({ error:'No file content provided' });

  try {
    const sn       = await getSnById(req.params.id);
    const fileType = fileName.toLowerCase();
    const lines    = content.replace(/\r/g,'').split('\n').filter(l => l.trim());

    let attInserted = 0, usersUpserted = 0, skipped = 0;

    // ── Detect and parse file type ──────────────────────────────────────
    const isUserFile = fileType.includes('user') || lines[0]?.startsWith('USER\t');
    const isAttFile  = !isUserFile && (fileType.includes('attlog') || lines[0]?.split('\t').length >= 4 && !lines[0]?.startsWith('FP'));
    if (isAttFile) {
      // Attendance log format: PIN\tDateTime\tVerify\tInOut[\tWorkCode]
      const records = parseAttlog(lines.join('\n'));
      attInserted   = await saveAttlogs(sn, records);
      await incrementLogCount(sn, attInserted);
      skipped = records.length - attInserted;
      console.log(`[ZK USB] attlog ${sn}: ${records.length} parsed, ${attInserted} new`);
    }

    if (!isAttFile && (isUserFile || lines[0]?.split('\t').length >= 3)) {
      // User data format — try both USER\t... prefix and raw tab format
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // Strip "USER\t" prefix if present
        const data = trimmed.startsWith('USER\t') ? trimmed.slice(5) : trimmed;

        // Try key=value format first (from OPERLOG style)
        if (data.includes('PIN=')) {
          const kv = parseKeyValueLine(data);
          if (kv.PIN) { await saveDeviceUser(sn, kv); usersUpserted++; }
        } else {
          // Positional format: PIN\tName\tPri\tPasswd\tCard\tGrp\tTZs\tVerify
          const parts = data.split('\t');
          if (parts.length >= 2 && parts[0]) {
            const kv = {
              PIN: parts[0], Name: parts[1]||'', Pri: parts[2]||'0',
              Passwd: parts[3]||'', Card: parts[4]||'0',
            };
            await saveDeviceUser(sn, kv);
            usersUpserted++;
          }
        }
      }
      console.log(`[ZK USB] user data ${sn}: ${usersUpserted} users`);
    }

    res.json({
      ok:true, sn, fileName, totalLines: lines.length,
      attInserted, usersUpserted, skipped,
      message: `Imported ${attInserted} attendance records + ${usersUpserted} users`,
    });
  } catch (err) {
    logError('[ZK USB] upload error:', err);
    res.status(500).json({ error: err.message });
  }
};
router.post('/devices/:id/usb-upload', usbUploadHandler);
// Excel → attendance logs (client converts the sheet to attlog lines). Super Admin only.
router.post('/devices/:id/excel-upload', requireRole('superAdmin'), (req, res) => {
  req.body = { fileName: 'attlog_excel.dat', content: req.body?.content || '' };
  return usbUploadHandler(req, res);
});

// ── Unlock door (guide §12) ───────────────────────────────────────────────
router.post('/devices/:id/unlock', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'AC_UNLOCK');
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Set device timezone (Nepal Standard Time UTC+5:45) ───────────────────
// Three-command sequence:
//   1. SET OPTION MachineTZFunOn=0   — disable automatic DST adjustment
//   2. SET OPTION MachineTZ=+0545    — set fixed UTC+5:45 offset
//   3. RELOAD OPTIONS                — force re-handshake so device applies settings
router.post('/devices/:id/set-timezone', async (req, res) => {
  try {
    const sn   = await getSnById(req.params.id);
    const cmd1 = await queueCommand(sn, 'SET OPTION', 'MachineTZFunOn=0');
    const cmd2 = await queueCommand(sn, 'SET OPTION', 'MachineTZ=+0545');
    const cmd3 = await queueCommand(sn, 'RELOAD OPTIONS');
    res.json({ ok:true, sn, commands:[cmd1.command_payload, cmd2.command_payload, cmd3.command_payload] });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Custom command — queue any raw ADMS command for the device ────────────
router.post('/devices/:id/custom-command', async (req, res) => {
  const { command } = req.body;
  if (!command?.trim()) return res.status(400).json({ error:'command is required' });
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, command.trim());
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Force re-handshake (guide §13: RELOAD OPTIONS) ───────────────────────
router.post('/devices/:id/reload-options', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'RELOAD OPTIONS');
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Reboot device ─────────────────────────────────────────────────────────
// Guide: REBOOT command — device wipes FP templates from RAM on reboot
router.post('/devices/:id/reboot', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'REBOOT');
    res.json({ ok:true, sn, command:cmd.command_payload,
      warning:'Device will wipe all FP templates from RAM on reboot. Auto-restore will run on next handshake if templates are stored server-side.' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Enable / Disable device ───────────────────────────────────────────────
router.post('/devices/:id/enable',  async (req, res) => {
  try { const sn=await getSnById(req.params.id); const cmd=await queueCommand(sn,'ENABLE');  res.json({ ok:true,sn,command:cmd.command_payload }); }
  catch (err) { res.status(err.status||500).json({ error:err.message }); }
});
router.post('/devices/:id/disable', async (req, res) => {
  try { const sn=await getSnById(req.params.id); const cmd=await queueCommand(sn,'DISABLE'); res.json({ ok:true,sn,command:cmd.command_payload }); }
  catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Clear device attendance logs — guide: CLEAR LOG ───────────────────────
router.post('/devices/:id/clear-attlog', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'CLEAR LOG');
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Clear all data on device — guide: CLEAR DATA ──────────────────────────
router.post('/devices/:id/clear-all-data', canManageDevices, async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'CLEAR DATA');
    res.json({ ok:true, sn, command:cmd.command_payload,
      warning:'This clears ALL data (users, FP templates, attendance logs) from the device.' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Clear all users from device — guide: CLEAR ALL USERINFO ──────────────
router.post('/devices/:id/clear-all-users', canManageDevices, async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'CLEAR ALL USERINFO');
    // Drop the server-side template store for this device too — otherwise the
    // next RESTART's autoRestoreTemplates() re-pushes every template and
    // recreates all the wiped users on the device.
    await pool.query('DELETE FROM zkteco_fingerprints WHERE device_sn=$1', [sn]);
    res.json({ ok:true, sn, command:cmd.command_payload,
      warning:'This wipes all user records and biometric templates from the device.' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Clear attendance photos — guide: CLEAR PHOTO ──────────────────────────
router.post('/devices/:id/clear-photo', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'CLEAR PHOTO');
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Clear biometric templates (FP/face) from device — guide: CLEAR BIODATA ─
router.post('/devices/:id/clear-biodata', canManageDevices, async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'CLEAR BIODATA');
    res.json({ ok:true, sn, command:cmd.command_payload,
      warning:'This wipes all fingerprint/face templates from the device. User records (PIN/name/card) are kept.' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Force device to check and send logs — guide: LOG ─────────────────────
router.post('/devices/:id/send-log', async (req, res) => {
  try {
    const sn  = await getSnById(req.params.id);
    const cmd = await queueCommand(sn, 'LOG');
    res.json({ ok:true, sn, command:cmd.command_payload,
      note:'Device will immediately push any pending attendance logs to server.' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Query attendance logs by time range — guide: DATA QUERY ATTLOG ────────
// Device pushes matching ATTLOG rows back via cdata POST
router.post('/devices/:id/query-attlog', async (req, res) => {
  const { startTime, endTime } = req.body;
  if (!startTime || !endTime) return res.status(400).json({ error:'startTime and endTime required (YYYY-MM-DD HH:MM:SS)' });
  try {
    const sn     = await getSnById(req.params.id);
    const params = `StartTime=${fmtDt(startTime)}\tEndTime=${fmtDt(endTime)}`;
    const cmd    = await queueCommand(sn, 'DATA QUERY ATTLOG', params);
    res.json({ ok:true, sn, command:cmd.command_payload,
      note:'Device will push matching attendance records back to the server (~30s).' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Query attendance photos by time range — guide: DATA QUERY ATTPHOTO ────
// Device pushes matching photo records back via cdata POST
router.post('/devices/:id/query-attphoto', async (req, res) => {
  const { startTime, endTime } = req.body;
  if (!startTime || !endTime) return res.status(400).json({ error:'startTime and endTime required (YYYY-MM-DD HH:MM:SS)' });
  try {
    const sn     = await getSnById(req.params.id);
    const params = `StartTime=${fmtDt(startTime)}\tEndTime=${fmtDt(endTime)}`;
    const cmd    = await queueCommand(sn, 'DATA QUERY ATTPHOTO', params);
    res.json({ ok:true, sn, command:cmd.command_payload,
      note:'Device will push matching attendance photos back to the server (~30s).' });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ── Verify/proofreading attendance records — guide: VERIFY SUM ATTLOG ─────
// Device checks its local logs against server records for the given time range
router.post('/devices/:id/verify-attlog', async (req, res) => {
  const { startTime, endTime } = req.body;
  if (!startTime || !endTime) return res.status(400).json({ error:'startTime and endTime required (YYYY-MM-DD HH:MM:SS)' });
  try {
    const sn     = await getSnById(req.params.id);
    const params = `StartTime=${fmtDt(startTime)}\tEndTime=${fmtDt(endTime)}`;
    const cmd    = await queueCommand(sn, 'VERIFY SUM ATTLOG', params);
    res.json({ ok:true, sn, command:cmd.command_payload });
  } catch (err) { res.status(err.status||500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  SYNC DEVICE USERS → eHajiri STAFF
// ═══════════════════════════════════════════════════════

router.post('/sync-to-staff', async (req, res) => {
  try {
    const r1 = await pool.query(`
      UPDATE zkteco_users zu SET employee_id=u.id FROM users u
      WHERE TRIM(u.device_id)=TRIM(zu.pin) AND u.active=TRUE AND zu.employee_id IS NULL`);
    const r2 = await pool.query(`
      UPDATE zkteco_users zu SET employee_id=u.id FROM users u
      WHERE LOWER(REGEXP_REPLACE(TRIM(u.full_name),'\\s+',' ','g'))
          = LOWER(REGEXP_REPLACE(TRIM(zu.name),'\\s+',' ','g'))
        AND zu.name IS NOT NULL AND TRIM(zu.name)<>''
        AND zu.employee_id IS NULL AND u.active=TRUE`);
    const r3 = await pool.query(`
      UPDATE users u SET device_id=zu.pin FROM zkteco_users zu
      WHERE zu.employee_id=u.id AND (u.device_id IS NULL OR TRIM(u.device_id)='')`);
    await pool.query(`
      UPDATE zkteco_attendance_logs al SET employee_id=zu.employee_id
      FROM zkteco_users zu WHERE al.pin=zu.pin AND al.device_sn=zu.device_sn
        AND al.employee_id IS NULL AND zu.employee_id IS NOT NULL`);
    res.json({ ok:true, matched:r1.rowCount+r2.rowCount, byPin:r1.rowCount, byName:r2.rowCount, staffUpdated:r3.rowCount });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  SYNC eHajiri STAFF NAMES → DEVICES (reverse of sync-to-staff)
// ═══════════════════════════════════════════════════════

/* Push each active staff member's eHajiri full_name to every active device in
 * the Area(s) their device user belongs to. Device users with no Area fall
 * back to the device they were enrolled on. Also updates zkteco_users.name so
 * later Area syncs don't reintroduce the stale device-side name. */
router.post('/sync-names-to-devices', async (req, res) => {
  try {
    const { rows: emps } = await pool.query(`
      SELECT id, full_name, TRIM(device_id) AS pin FROM users
      WHERE active=TRUE AND device_id IS NOT NULL AND TRIM(device_id)<>''
        AND full_name IS NOT NULL AND TRIM(full_name)<>''`);
    let staffSynced = 0, commandsQueued = 0, skippedNoDevice = 0;
    const allTargets = new Set();
    for (const emp of emps) {
      const { rows: dus } = await pool.query(
        `SELECT pin, area_id, device_sn, privilege, card_no FROM zkteco_users WHERE TRIM(pin)=$1`,
        [emp.pin]);
      const targets = new Set();
      let privilege = 0, card = '';
      for (const du of dus) {
        privilege = du.privilege || 0;
        card      = du.card_no   || '';
        if (du.area_id) {
          const { rows: devs } = await pool.query(
            `SELECT serial_number FROM zkteco_devices
             WHERE area_id=$1 AND serial_number IS NOT NULL AND active=TRUE`,
            [du.area_id]);
          devs.forEach(d => targets.add(d.serial_number));
        } else if (du.device_sn) {
          const { rows: [d] } = await pool.query(
            `SELECT serial_number FROM zkteco_devices WHERE serial_number=$1 AND active=TRUE`,
            [du.device_sn]);
          if (d) targets.add(d.serial_number);
        }
      }
      if (!targets.size) { skippedNoDevice++; continue; }
      const grp    = await resolveGrpForEmployee(emp.id);
      const params = buildUserInfoParams({ pin:emp.pin, name:emp.full_name, privilege, card, grp });
      for (const sn of targets) {
        await queueCommand(sn, 'DATA UPDATE USERINFO', params);
        commandsQueued++;
        allTargets.add(sn);
      }
      await pool.query(`UPDATE zkteco_users SET name=$1 WHERE TRIM(pin)=$2`, [emp.full_name, emp.pin]);
      staffSynced++;
    }
    console.log(`[ZK Sync Names] ${staffSynced} staff → ${allTargets.size} devices (${commandsQueued} commands, ${skippedNoDevice} staff with no reachable device)`);
    res.json({ ok:true, staffSynced, devices:allTargets.size, commandsQueued, skippedNoDevice });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/device-users/:id/link', async (req, res) => {
  const { employeeId } = req.body;
  if (!employeeId) return res.status(400).json({ error:'employeeId required' });
  try {
    const { rows } = await pool.query(
      'UPDATE zkteco_users SET employee_id=$1 WHERE id=$2 RETURNING *',
      [employeeId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error:'Device user not found' });
    const { pin, device_sn } = rows[0];
    await pool.query(
      `UPDATE users SET device_id=$1 WHERE id=$2 AND (device_id IS NULL OR TRIM(device_id)='')`,
      [pin, employeeId]
    );
    await pool.query(
      `UPDATE zkteco_attendance_logs SET employee_id=$1
       WHERE pin=$2 AND device_sn=$3 AND employee_id IS NULL`,
      [employeeId, pin, device_sn]
    );
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/device-users/:id/unlink', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE zkteco_users SET employee_id=NULL WHERE id=$1 RETURNING *',
      [req.params.id]
    );
    res.json(rows[0]||{ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// This tenant's own auto-generated staff-login domain — "<deviceId>@<this>"
// — must be the SAME slug already deduped across every other tenant at
// creation time (LicenseAdmin's generateSeedEmails/pushCompanyInfoToTenant,
// stored here as app_settings.main.companyEmailDomain), not something this
// process invents on its own. Falls back to slugifying the company name
// locally only for a tenant whose company info was never filled in/pushed —
// that fallback has no cross-tenant dedup guarantee, but is still far safer
// than every tenant sharing one hardcoded domain.
async function resolveTenantEmailDomain() {
  const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key='main'`);
  const settings = rows[0]?.value || {};
  if (settings.companyEmailDomain) return settings.companyEmailDomain;
  if (settings.companyNameEn) {
    const slug = settings.companyNameEn.trim().toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 40) || 'tenant';
    return `${slug}.com.np`;
  }
  return 'planetinfosys.com.np';
}

// ── Import device users → create/update staff ─────────────────────────────
router.post('/import-to-staff', async (req, res) => {
  const emailDomain = await resolveTenantEmailDomain();
  const { rows: dus } = await pool.query(`
    SELECT zu.*, d.name AS device_name FROM zkteco_users zu
    LEFT JOIN zkteco_devices d ON d.serial_number=zu.device_sn
    ORDER BY CASE WHEN zu.pin~'^[0-9]+$' THEN zu.pin::int ELSE 99999 END, (zu.employee_id IS NULL), zu.id`);

  // One staff member per PIN: the same person has a zkteco_users row per device
  // (and stale rows from removed devices) — import each PIN once (the linked copy
  // first, per the ORDER BY), then link every device copy + its logs to that staff.
  const seenPins = new Set();
  const uniqueDus = dus.filter(du => {
    const k = String(du.pin || '').trim();
    if (!k || seenPins.has(k)) return false;
    seenPins.add(k); return true;
  });
  const linkAllCopies = async (empId, pin) => {
    await pool.query('UPDATE zkteco_users SET employee_id=$1 WHERE TRIM(pin)=$2 AND employee_id IS NULL', [empId, pin]);
    await pool.query('UPDATE zkteco_attendance_logs SET employee_id=$1 WHERE TRIM(pin)=$2 AND employee_id IS NULL', [empId, pin]);
  };

  let created=0, updated=0, skipped=0;
  const results=[];
  for (const du of uniqueDus) {
    const pin    = du.pin.trim();
    // Some devices' own stored name already has the PIN appended (e.g. an
    // earlier bulk name-upload to the device used it to disambiguate similar
    // names) — strip that exact " [PIN]" suffix so it isn't imported as part
    // of the staff member's actual name; every screen that shows Full Name
    // (Staff Detail, Reports, Recommendator/Approval, Leave, OT, ...) reads
    // this same field, so cleaning it once here keeps it clean everywhere.
    let rawName = (du.name||'').trim();
    const pinSuffix = ` [${pin}]`;
    if (rawName.endsWith(pinSuffix)) rawName = rawName.slice(0, -pinSuffix.length).trim();
    const name   = rawName && rawName!==pin ? rawName : `Staff ${pin}`;
    const email  = `${pin}@${emailDomain}`;
    const avatar = name[0]?.toUpperCase()||'S';
    try {
      if (du.employee_id) {
        await pool.query(`UPDATE users SET device_id=$1,email=CASE WHEN(email IS NULL OR TRIM(email)='')THEN $2 ELSE email END WHERE id=$3`,
          [pin,email,du.employee_id]);
        await linkAllCopies(du.employee_id, pin);
        updated++; results.push({ pin,name,email,action:'updated' });
      } else {
        const existByPin = await pool.query('SELECT id FROM users WHERE TRIM(device_id)=$1 LIMIT 1',[pin]);
        if (existByPin.rows[0]) {
          const empId=existByPin.rows[0].id;
          await pool.query(`UPDATE users SET device_id=$1,email=CASE WHEN(email IS NULL OR TRIM(email)='')THEN $2 ELSE email END WHERE id=$3`,[pin,email,empId]);
          await linkAllCopies(empId, pin);
          updated++; results.push({ pin,name,email,action:'linked' });
        } else {
          const empCode=`DEV${pin}`, username=`dev${pin}`;
          const existDev=await pool.query('SELECT id FROM users WHERE employee_id=$1 OR username=$2 LIMIT 1',[empCode,username]);
          let empDbId;
          if (existDev.rows[0]) {
            empDbId=existDev.rows[0].id;
            await pool.query(`UPDATE users SET device_id=$1,email=CASE WHEN(email IS NULL OR TRIM(email)='')THEN $2 ELSE email END WHERE id=$3`,[pin,email,empDbId]);
            updated++; results.push({ pin,name,email,action:'updated' });
          } else {
            const { rows:[newEmp] } = await pool.query(
              `INSERT INTO users(employee_id,username,password,full_name,email,device_id,role,avatar,active,emp_status)
               VALUES($1,$2,$1,$3,$4,$5,'employee',$6,TRUE,'Active') RETURNING id`,
              [empCode,username,name,email,pin,avatar]);
            empDbId=newEmp.id;
            created++; results.push({ pin,name,email,action:'created',empCode });
          }
          await linkAllCopies(empDbId, pin);
        }
      }
      syncEmailDirectory({ action: 'upsert', newEmail: email });
    } catch (err) { skipped++; results.push({ pin,name,email,action:'error',error:err.message }); }
  }
  res.json({ ok:true, created, updated, skipped, total:uniqueDus.length, results });
});

// ═══════════════════════════════════════════════════════
//  ATTENDANCE LOGS
// ═══════════════════════════════════════════════════════

router.get('/logs', async (req, res) => {
  const page=Math.max(1,parseInt(req.query.page||'1'));
  const limit=Math.min(200,parseInt(req.query.limit||'50'));
  const offset=(page-1)*limit;
  const { sn,pin,from,to } = req.query;
  const conds=[]; const params=[]; let p=1;
  if (sn)   { conds.push(`l.device_sn=$${p++}`);  params.push(sn);  }
  if (pin)  { conds.push(`l.pin=$${p++}`);          params.push(pin); }
  if (from) { conds.push(`l.check_time>=$${p++}`);  params.push(from); }
  if (to)   { conds.push(`l.check_time<=$${p++}`);  params.push(to+'T23:59:59Z'); }
  const where=conds.length?'WHERE '+conds.join(' AND '):'';
  try {
    const countRes=await pool.query(`SELECT COUNT(*) FROM zkteco_attendance_logs l ${where}`,params);
    const total=parseInt(countRes.rows[0].count);
    const dataRes=await pool.query(
      `SELECT l.*,u.full_name AS employee_name,${LOG_KIND_SQL} AS kind FROM zkteco_attendance_logs l
       LEFT JOIN users u ON u.id=l.employee_id ${where} ORDER BY l.check_time DESC
       LIMIT $${p++} OFFSET $${p}`,
      [...params,limit,offset]);
    res.json({ total,page,limit,rows:dataRes.rows.map(describeLogRow) });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/logs', async (req, res) => {
  const { sn } = req.query;
  try {
    if (sn) await pool.query('DELETE FROM zkteco_attendance_logs WHERE device_sn=$1',[sn]);
    else    await pool.query('DELETE FROM zkteco_attendance_logs');
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  DEVICE USERS
// ═══════════════════════════════════════════════════════

router.get('/device-users', async (req, res) => {
  const { sn, pin } = req.query;
  try {
    const conditions = [];
    const params = [];
    if (sn)  { params.push(sn);  conditions.push(`zu.device_sn=$${params.length}`); }
    if (pin) { params.push(pin); conditions.push(`zu.pin=$${params.length}`); }
    const cond = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    // Aggregate fingerprint slots per user (array of {fid, template_size, has_template})
    const { rows } = await pool.query(`
      SELECT zu.*,
             e.full_name       AS employee_name,
             e.employee_id     AS staff_code,
             e.department      AS staff_dept,
             e.position        AS staff_post,
             e.branch          AS staff_branch,
             e.device_id       AS staff_device_id,
             e.access_expires  AS access_expires,
             e.access_expiry_mode AS access_expiry_mode,
             e.access_valid_from AS access_valid_from,
             e.access_valid_to   AS access_valid_to,
             e.access_valid_count AS access_valid_count,
             zd.id              AS device_row_id,
             zd.name            AS device_name,
             zd.location        AS device_location,
             COALESCE(
               json_agg(
                 json_build_object(
                   'fid',          f.finger_id,
                   'size',         f.template_size,
                   'has_template', (f.template_data IS NOT NULL)
                 ) ORDER BY f.finger_id
               ) FILTER (WHERE f.id IS NOT NULL),
               '[]'::json
             ) AS fp_slots,
             COUNT(f.id)::int AS fp_slots_count
      FROM   zkteco_users zu
      LEFT   JOIN users e ON e.id = zu.employee_id
      LEFT   JOIN zkteco_devices zd ON zd.serial_number = zu.device_sn
      LEFT   JOIN zkteco_fingerprints f
               ON f.device_sn = zu.device_sn AND f.pin = zu.pin
      ${cond}
      GROUP  BY zu.id, e.full_name, e.employee_id, e.department, e.position, e.branch, e.device_id,
                e.access_expires, e.access_expiry_mode, e.access_valid_from, e.access_valid_to, e.access_valid_count,
                zd.id, zd.name, zd.location
      ORDER  BY zu.device_sn,
                CASE WHEN zu.pin ~ '^[0-9]+$' THEN zu.pin::int ELSE 99999 END
    `, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// Updates the local record AND pushes the change to the physical device via
// DATA UPDATE USERINFO (mirrors the queueing pattern clear-admin uses above) —
// without this, a privilege/name/card change here would silently never reach
// the hardware until the next full user sync.
router.put('/device-users/:id', canManageDevices, async (req, res) => {
  const { name, privilege, cardNo } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE zkteco_users
       SET name=COALESCE($1,name), privilege=COALESCE($2,privilege), card_no=COALESCE($3,card_no)
       WHERE id=$4 RETURNING *`,
      [name ?? null, privilege ?? null, cardNo ?? null, req.params.id]
    );
    const updated = rows[0];
    if (!updated) return res.status(404).json({ error:'Not found' });

    if (name !== undefined || privilege !== undefined || cardNo !== undefined) {
      const cmdParams = buildUserInfoParams({
        pin: updated.pin, name: updated.name || '', privilege: updated.privilege || 0, card: updated.card_no || '',
      });
      await queueCommand(updated.device_sn, 'DATA UPDATE USERINFO', cmdParams);
    }
    res.json(updated);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/device-users/:id', async (req, res) => {
  try {
    // Archive (not delete) this user's stored FP templates for the same
    // device first — else autoRestoreTemplates() resurrects the user on the
    // device after its next RESTART (see /devices/:id/delete-user). Archiving
    // instead of a hard delete keeps the template restorable via /restore-user.
    const { rows: [du] } = await pool.query('SELECT pin, device_sn FROM zkteco_users WHERE id=$1', [req.params.id]);
    if (du) await pool.query(
      'UPDATE zkteco_fingerprints SET archived_at=NOW() WHERE pin=$1 AND device_sn=$2 AND archived_at IS NULL',
      [du.pin, du.device_sn]
    );
    await pool.query('DELETE FROM zkteco_users WHERE id=$1',[req.params.id]);
    res.json({ ok:true });
  }
  catch (err) { res.status(500).json({ error:err.message }); }
});

// ── Clear attendance logs for all users on a device ───────────────────────
// Used by "Clear Users Logs" button in Device Users tab
router.delete('/device-users/logs/:deviceSn', async (req, res) => {
  const { deviceSn } = req.params;
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM zkteco_attendance_logs
       WHERE device_sn=$1`,
      [deviceSn]
    );
    // Also reset the attlog_stamp so the next sync fetches all logs again
    await pool.query(
      'UPDATE zkteco_devices SET attlog_stamp=NULL, log_count=0 WHERE serial_number=$1',
      [deviceSn]
    );
    res.json({ ok:true, deleted:rowCount, deviceSn });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  FINGERPRINTS
// ═══════════════════════════════════════════════════════

router.get('/fingerprints', async (req, res) => {
  const { sn } = req.query;
  try {
    const cond=sn?'WHERE f.device_sn=$1':''; const params=sn?[sn]:[];
    const { rows }=await pool.query(
      `SELECT f.id,f.device_sn,f.pin,f.finger_id,f.template_size,f.valid,
              f.enrolled_at,(f.template_data IS NOT NULL) AS has_template,
              u.full_name AS employee_name
       FROM zkteco_fingerprints f
       LEFT JOIN zkteco_users zu ON zu.device_sn=f.device_sn AND zu.pin=f.pin
       LEFT JOIN users u ON u.id=zu.employee_id ${cond}
       ORDER BY f.device_sn,CASE WHEN f.pin~'^[0-9]+$' THEN f.pin::int ELSE 99999 END,f.finger_id`,
      params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  COMMANDS
// ═══════════════════════════════════════════════════════

router.get('/commands', async (req, res) => {
  const { sn } = req.query;
  try {
    const cond=sn?'WHERE c.device_sn=$1':''; const params=sn?[sn]:[];
    const { rows }=await pool.query(
      `SELECT c.*, u.full_name AS created_by_name
       FROM   zkteco_commands c
       LEFT   JOIN users u ON u.id = c.created_by_user_id
       ${cond} ORDER BY c.created_at DESC LIMIT 200`,params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/commands', async (req, res) => {
  const { deviceSn, commandPayload } = req.body;
  if (!deviceSn||!commandPayload) return res.status(400).json({ error:'deviceSn and commandPayload required' });
  try {
    // Route through queueCommand() so the C:<id>: wrapper always matches this
    // row's real id. A hand-typed id here (the UI used to suggest "C:1001:...")
    // made markCommandDoneByCmdId's fallback lookup match on that literal text
    // instead — unscoped by device, so a different device reusing the same
    // example id could get its ack applied to THIS device's command, or vice
    // versa. Stripping it and letting queueCommand() re-generate it from the
    // actual row id removes that ambiguity entirely.
    const cmdText = commandPayload.replace(/^C:\d+:\s*/i, '').trim();
    if (!cmdText) return res.status(400).json({ error:'Command text required' });
    const cmd = await queueCommand(deviceSn, cmdText);
    res.status(201).json(cmd);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ── Clear commands — delete all, by SN, or only PENDING ─────────────────
router.delete('/commands', async (req, res) => {
  const { sn, status } = req.query;
  try {
    const conds = []; const params = [];
    if (sn)     { conds.push(`device_sn=$${params.length+1}`);   params.push(sn); }
    if (status) { conds.push(`status=$${params.length+1}`);       params.push(status); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const { rowCount } = await pool.query(`DELETE FROM zkteco_commands ${where}`, params);
    res.json({ ok:true, deleted:rowCount });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  STATS
// ═══════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════
//  AREAS — hierarchical access control zones
//  Hierarchy: Company (root) → Branches → Sub-areas
// ═══════════════════════════════════════════════════════

/* Build a flat list ordered by tree depth (parent before children).
   Also resolves full breadcrumb for display. */
async function getAreasOrdered() {
  const { rows } = await pool.query(`
    WITH RECURSIVE area_tree AS (
      -- Root areas (no parent)
      SELECT id, code, name, parent_id, description, sort_order, 0 AS depth,
             name::TEXT AS breadcrumb,
             ARRAY[id]  AS path
      FROM   zkteco_areas
      WHERE  parent_id IS NULL

      UNION ALL

      -- Children
      SELECT a.id, a.code, a.name, a.parent_id, a.description, a.sort_order,
             at.depth + 1,
             (at.breadcrumb || ' › ' || a.name)::TEXT,
             at.path || a.id
      FROM   zkteco_areas a
      JOIN   area_tree at ON at.id = a.parent_id
    )
    SELECT at.*,
           p.name AS parent_name,
           (
             SELECT COUNT(*)::int FROM zkteco_devices d
             WHERE  d.area_id = at.id
           ) AS device_qty,
           (
             -- Users explicitly stamped with this area PLUS users enrolled on
             -- any device assigned to it — direct on-device enrollments never
             -- get zkteco_users.area_id stamped, so counting the column alone
             -- undercounts (showed 2 when the area's device held 19 users).
             SELECT COUNT(DISTINCT zu.pin)::int FROM zkteco_users zu
             WHERE  zu.area_id = at.id
                OR  zu.device_sn IN (
                      SELECT d2.serial_number FROM zkteco_devices d2
                      WHERE  d2.area_id = at.id AND d2.serial_number IS NOT NULL
                    )
           ) AS employee_qty
    FROM   area_tree at
    LEFT   JOIN zkteco_areas p ON p.id = at.parent_id
    ORDER  BY at.path
  `);
  return rows;
}

// ── List all areas ────────────────────────────────────────────────────────
router.get('/areas', async (_req, res) => {
  try { res.json(await getAreasOrdered()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Create area ───────────────────────────────────────────────────────────
router.post('/areas', async (req, res) => {
  const { name, parentId, description, sortOrder } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });

  // Auto-generate code from name: uppercase slug
  const baseCode = name.trim().toUpperCase().replace(/[^A-Z0-9]/g,'-').replace(/-+/g,'-').slice(0,20);
  let code = baseCode;
  // Ensure uniqueness
  const exist = await pool.query('SELECT id FROM zkteco_areas WHERE code=$1', [code]);
  if (exist.rows[0]) code = `${baseCode}-${Date.now().toString(36).toUpperCase().slice(-4)}`;

  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_areas (code, name, parent_id, description, sort_order)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [code, name.trim(), parentId||null, description||null, sortOrder||0]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code==='23505') return res.status(409).json({ error:'Area code already exists' });
    res.status(500).json({ error: err.message });
  }
});

// ── Update area ───────────────────────────────────────────────────────────
router.put('/areas/:id', async (req, res) => {
  const { name, parentId, description, sortOrder } = req.body;
  try {
    // Prevent circular reference — cannot set parent to self or descendant
    if (parentId) {
      const areas = await getAreasOrdered();
      const descendants = new Set();
      const collect = (pid) => {
        areas.filter(a => a.parent_id === pid).forEach(a => { descendants.add(a.id); collect(a.id); });
      };
      collect(parseInt(req.params.id));
      if (descendants.has(parseInt(parentId)) || parseInt(parentId) === parseInt(req.params.id)) {
        return res.status(400).json({ error:'Cannot set a descendant or self as parent' });
      }
    }
    const { rows } = await pool.query(
      `UPDATE zkteco_areas SET
         name        = COALESCE($1, name),
         parent_id   = $2,
         description = COALESCE($3, description),
         sort_order  = COALESCE($4, sort_order)
       WHERE id=$5 RETURNING *`,
      [name, parentId||null, description, sortOrder, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error:'Area not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Delete area ───────────────────────────────────────────────────────────
router.delete('/areas/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM zkteco_areas WHERE id=$1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error:'Area not found' });
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Seed initial areas from company + branches ────────────────────────────
// Creates a root company area, then one area per branch as children.
router.post('/areas/seed', async (req, res) => {
  try {
    const settingsRes = await pool.query(`SELECT value FROM app_settings WHERE key='general' LIMIT 1`);
    const general    = settingsRes.rows[0]?.value || {};
    const companyName = general.companyName || general.company_name || 'Company';

    const branchesRes = await pool.query('SELECT name FROM branches ORDER BY id');
    const branches    = branchesRes.rows.map(r => r.name).filter(Boolean);

    let created = 0;

    // Create root company area
    const rootCode = 'COMPANY';
    const rootExist = await pool.query('SELECT id FROM zkteco_areas WHERE code=$1', [rootCode]);
    let rootId;
    if (!rootExist.rows[0]) {
      const r = await pool.query(
        `INSERT INTO zkteco_areas (code, name, parent_id, sort_order) VALUES ($1,$2,NULL,0) RETURNING id`,
        [rootCode, companyName]
      );
      rootId = r.rows[0].id;
      created++;
    } else {
      rootId = rootExist.rows[0].id;
    }

    // Create branch areas as children of root
    for (let i = 0; i < branches.length; i++) {
      const bCode = branches[i].toUpperCase().replace(/[^A-Z0-9]/g,'-').replace(/-+/g,'-').slice(0,20);
      const exist = await pool.query('SELECT id FROM zkteco_areas WHERE code=$1', [bCode]);
      if (!exist.rows[0]) {
        await pool.query(
          `INSERT INTO zkteco_areas (code, name, parent_id, sort_order) VALUES ($1,$2,$3,$4)`,
          [bCode, branches[i], rootId, i + 1]
        );
        created++;
      }
    }

    res.json({ ok:true, created, company:companyName, branches });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════════════════════════════════
//  TIME ZONES
// ═══════════════════════════════════════════════════════

router.get('/timezones', async (_req, res) => {
  try { res.json((await pool.query('SELECT * FROM zkteco_timezones ORDER BY id')).rows); }
  catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/timezones', async (req, res) => {
  const { name, remarks, schedule } = req.body;
  if (!name) return res.status(400).json({ error:'name required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_timezones (name, remarks, schedule) VALUES ($1,$2,$3) RETURNING *`,
      [name, remarks||null, JSON.stringify(schedule||{})]
    );
    const pushed = await pushAccTimeZoneToAllDevices(rows[0]);
    res.status(201).json({ ...rows[0], pushedToDevices: pushed });
  } catch (err) {
    if (err.code==='23505') return res.status(409).json({ error:'Time zone name already exists' });
    res.status(500).json({ error:err.message });
  }
});

router.put('/timezones/:id', async (req, res) => {
  const { name, remarks, schedule } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE zkteco_timezones SET
         name=COALESCE($1,name), remarks=COALESCE($2,remarks), schedule=COALESCE($3,schedule)
       WHERE id=$4 RETURNING *`,
      [name, remarks, schedule ? JSON.stringify(schedule) : null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error:'Not found' });
    const pushed = await pushAccTimeZoneToAllDevices(rows[0]);
    res.json({ ...rows[0], pushedToDevices: pushed });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/timezones/:id', async (req, res) => {
  try {
    // "24-Hour Accessible" is the system default (pinned to AccGroup #1 — see
    // getOrCreateUnrestrictedLevel) and cannot be deleted.
    const { rows } = await pool.query('SELECT name FROM zkteco_timezones WHERE id=$1', [req.params.id]);
    const name = rows[0]?.name;
    if (!name) return res.status(404).json({ error:'Not found' });
    if (name === '24-Hour Accessible') {
      return res.status(403).json({ error:`"${name}" is a system record and cannot be deleted.` });
    }
    await pool.query('DELETE FROM zkteco_timezones WHERE id=$1', [req.params.id]);
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  ACCESS LEVELS
// ═══════════════════════════════════════════════════════

router.get('/access-levels', async (_req, res) => {
  try {
    // Being assigned to ANY level in a Shift Group covers every window the
    // shift covers (see buildAccGroupParams), so the Personnel count for a
    // grouped level reflects everyone in the WHOLE group, not just rows that
    // literally point at this exact level id — otherwise sibling levels in
    // the same shift would misleadingly show different counts.
    const { rows } = await pool.query(`
      SELECT al.*, tz.name AS timezone_name, za.name AS area_name, alg.name AS group_name,
             alg.access_group_id AS group_access_group_id,
             COALESCE(al.access_group_id, alg.access_group_id, al.id) AS effective_access_group_id,
             (
               SELECT COUNT(DISTINCT pa.employee_id)::int
               FROM   zkteco_person_access pa
               JOIN   zkteco_access_levels al2 ON al2.id = pa.access_level_id
               WHERE  al2.id = al.id OR (al.group_id IS NOT NULL AND al2.group_id = al.group_id)
             ) AS personnel_count
      FROM   zkteco_access_levels al
      LEFT   JOIN zkteco_timezones           tz  ON tz.id  = al.timezone_id
      LEFT   JOIN zkteco_areas               za  ON za.id  = al.area_id
      LEFT   JOIN zkteco_access_level_groups alg ON alg.id = al.group_id
      ORDER  BY al.id
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

/** Re-push AccGroup for every OTHER level in a Shift Group — their TZ mask is
 * the union of the whole group's timezones, so adding/removing a level
 * changes what mask siblings need too, not just the level being edited. */
async function pushGroupSiblings(groupId, excludeLevelId) {
  if (!groupId) return 0;
  const { rows } = await pool.query(
    `SELECT * FROM zkteco_access_levels WHERE group_id=$1 AND id<>$2`, [groupId, excludeLevelId]
  );
  let pushed = 0;
  for (const lv of rows) pushed += await pushAccGroupToAllDevices(lv);
  return pushed;
}

/** Re-push AccGroup for every level in a Shift Group — used when the group's
 * own AccessGroup Id override changes, since that shifts every member's
 * effective device-side group number, not just the TZ mask. */
async function pushAccGroupForGroupId(groupId) {
  if (!groupId) return 0;
  const { rows } = await pool.query(`SELECT * FROM zkteco_access_levels WHERE group_id=$1`, [groupId]);
  let pushed = 0;
  for (const lv of rows) pushed += await pushAccGroupToAllDevices(lv);
  return pushed;
}

router.post('/access-levels', async (req, res) => {
  const { name, timezoneId, areaId, remarks, groupId, accessGroupId, active, verifyMode, validHoliday } = req.body;
  if (!name) return res.status(400).json({ error:'name required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_access_levels (name, timezone_id, area_id, remarks, group_id, access_group_id, active, verify_mode, valid_holiday)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [name, timezoneId||null, areaId||null, remarks||null, groupId||null, accessGroupId||null, active!==false, verifyMode||0, !!validHoliday]
    );
    const pushed = await pushAccGroupToAllDevices(rows[0]);
    await pushGroupSiblings(rows[0].group_id, rows[0].id);
    res.status(201).json({ ...rows[0], pushedToDevices: pushed });
  } catch (err) {
    if (err.code==='23505') return res.status(409).json({ error:'Access level name already exists' });
    res.status(500).json({ error:err.message });
  }
});

router.put('/access-levels/:id', async (req, res) => {
  // Field-presence-aware: a key absent from the body means "leave it alone"
  // (preserve the existing value), an explicit null means "clear it" — these
  // are NOT the same thing. The old version always overwrote every column from
  // the body regardless of what was actually sent, so any partial update (e.g.
  // a frontend that no longer has a field for accessGroupId/verifyMode/
  // validHoliday) silently wiped those columns back to their defaults on every
  // save — and the same hole existed for timezoneId/areaId too.
  const b = req.body;
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  try {
    const { rows: before } = await pool.query('SELECT * FROM zkteco_access_levels WHERE id=$1', [req.params.id]);
    const cur = before[0];
    if (!cur) return res.status(404).json({ error:'Not found' });

    const name          = has('name')          ? b.name                  : cur.name;
    const timezoneId    = has('timezoneId')    ? (b.timezoneId||null)    : cur.timezone_id;
    const areaId        = has('areaId')        ? (b.areaId||null)        : cur.area_id;
    const remarks       = has('remarks')       ? b.remarks               : cur.remarks;
    const groupId       = has('groupId')       ? (b.groupId||null)       : cur.group_id;
    // System level's AccGroup is pinned to #1 regardless of what's sent — see
    // getOrCreateUnrestrictedLevel.
    const accessGroupId = cur.is_system ? 1 : (has('accessGroupId') ? (b.accessGroupId||null) : cur.access_group_id);
    const active        = has('active')        ? (b.active !== false)    : cur.active;
    const verifyMode    = has('verifyMode')    ? (Number(b.verifyMode)||0) : cur.verify_mode;
    const validHoliday  = has('validHoliday')  ? !!b.validHoliday        : cur.valid_holiday;

    const { rows } = await pool.query(
      `UPDATE zkteco_access_levels SET
         name=$1, timezone_id=$2, area_id=$3, remarks=$4, group_id=$6,
         access_group_id=$7, active=$8, verify_mode=$9, valid_holiday=$10
       WHERE id=$5 RETURNING *`,
      [name, timezoneId, areaId, remarks, req.params.id, groupId, accessGroupId, active, verifyMode, validHoliday]
    );
    if (!rows[0]) return res.status(404).json({ error:'Not found' });
    const pushed = await pushAccGroupToAllDevices(rows[0]);
    await pushGroupSiblings(rows[0].group_id, rows[0].id);
    // Left the previous group — its remaining members lose this level's timezone, refresh them too.
    if (before[0]?.group_id && before[0].group_id !== rows[0].group_id) {
      await pushGroupSiblings(before[0].group_id, rows[0].id);
    }
    res.json({ ...rows[0], pushedToDevices: pushed });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/access-levels/:id', async (req, res) => {
  try {
    const { rows: before } = await pool.query('SELECT group_id, is_system, name FROM zkteco_access_levels WHERE id=$1', [req.params.id]);
    if (before[0]?.is_system) {
      return res.status(403).json({ error:`"${before[0].name}" is a system record and cannot be deleted.` });
    }
    await pool.query('DELETE FROM zkteco_access_levels WHERE id=$1', [req.params.id]);
    if (before[0]?.group_id) await pushGroupSiblings(before[0].group_id, req.params.id);
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  ACCESS LEVEL GROUPS — "Shift Group": several Access Levels
//  (e.g. a Morning-in window + an Evening-out window) bundled under one
//  named shift so a person can be assigned the whole shift in one pick.
// ═══════════════════════════════════════════════════════

router.get('/access-level-groups', async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT alg.*, COUNT(al.id)::int AS level_count
      FROM   zkteco_access_level_groups alg
      LEFT   JOIN zkteco_access_levels al ON al.group_id = alg.id
      GROUP  BY alg.id
      ORDER  BY alg.name
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/access-level-groups', async (req, res) => {
  const { name, remarks, accessGroupId } = req.body;
  if (!name) return res.status(400).json({ error:'name required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_access_level_groups (name, remarks, access_group_id) VALUES ($1,$2,$3) RETURNING *`,
      [name, remarks||null, accessGroupId||null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code==='23505') return res.status(409).json({ error:'Shift group name already exists' });
    res.status(500).json({ error:err.message });
  }
});

router.put('/access-level-groups/:id', async (req, res) => {
  // accessGroupId uses COALESCE — the legacy "rename only" inline edit doesn't
  // send it, and that must not silently wipe out a previously-set override.
  const { name, remarks, accessGroupId } = req.body;
  try {
    const { rows: before } = await pool.query('SELECT access_group_id FROM zkteco_access_level_groups WHERE id=$1', [req.params.id]);
    const { rows } = await pool.query(
      `UPDATE zkteco_access_level_groups SET name=COALESCE($1,name), remarks=$2, access_group_id=COALESCE($3,access_group_id) WHERE id=$4 RETURNING *`,
      [name, remarks, accessGroupId||null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error:'Not found' });
    // Override number itself changed — every member level's effective device
    // group number shifted, so their AccGroup pushes need to go out again.
    if (before[0] && before[0].access_group_id !== rows[0].access_group_id) {
      await pushAccGroupForGroupId(rows[0].id);
    }
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/access-level-groups/:id', async (req, res) => {
  try {
    // Levels in this group fall back to ungrouped (group_id FK is ON DELETE SET NULL) —
    // not deleted, but their masks need re-pushing now that the group is gone.
    const { rows: members } = await pool.query('SELECT * FROM zkteco_access_levels WHERE group_id=$1', [req.params.id]);
    await pool.query('DELETE FROM zkteco_access_level_groups WHERE id=$1', [req.params.id]);
    for (const lv of members) await pushAccGroupToAllDevices({ ...lv, group_id: null });
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  ACCESS LEVEL MEMBERS — personnel assigned to a specific level
// ═══════════════════════════════════════════════════════

// Returns everyone assigned to this level — or, if it belongs to a Shift
// Group, everyone assigned to ANY level in that group, since membership in
// one already covers the whole shift. Keeps the "+ Personnel" panel showing
// the same people regardless of which sibling level you opened it from.
router.get('/access-levels/:id/members', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT pa.id AS pa_id,
             u.id, u.employee_id AS emp_code, u.full_name,
             SPLIT_PART(u.full_name,' ',1)                              AS first_name,
             SUBSTR(u.full_name, LENGTH(SPLIT_PART(u.full_name,' ',1))+2) AS last_name,
             u.department, u.branch, u.ranking_order, u.active
      FROM   zkteco_person_access pa
      JOIN   users u ON u.id = pa.employee_id
      JOIN   zkteco_access_levels al ON al.id = pa.access_level_id
      WHERE  pa.access_level_id = $1
         OR  al.group_id = (SELECT group_id FROM zkteco_access_levels WHERE id = $1)
      ORDER  BY (SELECT MIN(b.ranking_order) FROM branches b WHERE b.name = u.branch) ASC NULLS LAST,
               u.ranking_order ASC NULLS LAST, u.full_name ASC
    `, [req.params.id]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// Batch-add members to an access level. ADDITIVE — does not touch any OTHER
// level the employee already holds (a person can be tracked under several
// levels at once for rosters/personnel counts; see resolveGrpForEmployee for
// what actually gets enforced on the device). Also pushes the resulting Grp to
// the employee's devices — this table is shared with Staff → Device
// Connectivity and Access Rules → By Person, so a change made here must reach
// the physical device the same way a change from those screens does.
router.post('/access-levels/:id/members', async (req, res) => {
  const { employeeIds } = req.body;
  if (!Array.isArray(employeeIds) || !employeeIds.length)
    return res.status(400).json({ error:'employeeIds array required' });
  try {
    const lvRes = await pool.query('SELECT * FROM zkteco_access_levels WHERE id=$1', [req.params.id]);
    const lv = lvRes.rows[0];
    if (!lv) return res.status(404).json({ error:'Not found' });
    let added = 0, syncedDevices = 0;
    for (const empId of employeeIds) {
      try {
        await pool.query(
          `INSERT INTO zkteco_person_access (employee_id, access_level_id, timezone_id, area_id)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (employee_id, area_id, access_level_id) DO UPDATE SET timezone_id=$3`,
          [empId, req.params.id, lv.timezone_id||null, lv.area_id||null]
        );
        added++;
        // Push whatever level now wins for this employee (may differ from the one
        // just added, if they already held a more-recently-assigned level).
        const effectiveGrp = await resolveGrpForEmployee(empId);
        syncedDevices += await syncPersonToAreaDevices(empId, lv.area_id||null, effectiveGrp);
      } catch { /* skip duplicate */ }
    }
    res.json({ ok:true, added, syncedDevices });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// Remove one member from an access level. Re-resolves and pushes whatever Grp
// they should fall back to (another level they hold, or the default
// Unrestricted level) so the device's actual access group never lags behind
// what this screen shows.
router.delete('/access-levels/:id/members/:employeeId', async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM zkteco_person_access WHERE access_level_id=$1 AND employee_id=$2',
      [req.params.id, req.params.employeeId]
    );
    const grp = await resolveGrpForEmployee(req.params.employeeId);
    const syncedDevices = await syncPersonToAreaDevices(req.params.employeeId, null, grp);
    res.json({ ok:true, syncedDevices });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  ACCESS BY PERSON
// ═══════════════════════════════════════════════════════

router.get('/person-access', async (_req, res) => {
  try {
    // level_names is the single level's name, UNLESS it belongs to a Shift
    // Group — then it's every level in that group joined together (e.g.
    // "1 Morning 08:00-09:00 | 2 Evening 17:00-23:00"), since membership in
    // one level already covers every window the whole group/shift grants.
    const { rows } = await pool.query(`
      SELECT pa.*, u.full_name, u.employee_id AS emp_code, u.department,
             al.name AS level_name, tz.name AS timezone_name, za.name AS area_name,
             alg.name AS group_name,
             COALESCE(
               (SELECT STRING_AGG(al2.name, ' | ' ORDER BY al2.id)
                FROM   zkteco_access_levels al2
                WHERE  al2.group_id = al.group_id),
               al.name
             ) AS level_names
      FROM   zkteco_person_access pa
      JOIN   users u ON u.id = pa.employee_id
      LEFT   JOIN zkteco_access_levels al ON al.id = pa.access_level_id
      LEFT   JOIN zkteco_timezones     tz ON tz.id = pa.timezone_id
      LEFT   JOIN zkteco_areas         za ON za.id = pa.area_id
      LEFT   JOIN zkteco_access_level_groups alg ON alg.id = al.group_id
      ORDER  BY u.full_name
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

/** Push the resolved Grp to every device in a given area for one employee.
 * If areaId is null, falls back to wherever they're already enrolled
 * (preserves single-person/no-area callers, e.g. the Device Connectivity panel). */
async function syncPersonToAreaDevices(employeeId, areaId, grp) {
  const { rows: [emp] } = await pool.query('SELECT device_id AS pin, full_name FROM users WHERE id=$1', [employeeId]);
  if (!emp?.pin) return 0;
  const { rows: devices } = areaId
    ? await pool.query(
        `SELECT serial_number FROM zkteco_devices WHERE area_id=$1 AND serial_number IS NOT NULL AND active=TRUE`,
        [areaId])
    : await pool.query(
        `SELECT DISTINCT device_sn AS serial_number FROM zkteco_users WHERE employee_id=$1`,
        [employeeId]);
  for (const d of devices) {
    const uParams = buildUserInfoParams({ pin: emp.pin, name: emp.full_name, grp });
    await queueCommand(d.serial_number, 'DATA UPDATE USERINFO', uParams);
  }
  return devices.length;
}

// Accepts either a single employeeId/areaId (back-compat, e.g. Device Connectivity's
// quick Access Level save) or employeeIds[]/areaIds[] for bulk assignment — every
// staff × area combination gets its own person_access row, synced to that area's
// devices. Time Zone is no longer settable here — Access Level alone determines it.
//
// accessLevelIds (plural) lets a person be tracked under SEVERAL Access Levels at
// once (e.g. shows up in both the "07-10" and "17-23:59" rosters/personnel counts).
// This does NOT combine them into one device-side AccGroup (that approach — a
// synthesized multi-period AccGroup — caused the device to reject scans with
// "Invalid Combination"). The device can only ever enforce ONE Grp per person, so
// resolveGrpForEmployee() picks whichever level was assigned most recently; the
// rest stay purely as app-side roster/reporting data.
//
// Replace, don't accumulate: each call wipes this employee's existing rows for the
// targeted area(s) first, then re-inserts exactly the levels passed in — so the
// selection sent here always becomes the complete set for that area.
router.post('/person-access', async (req, res) => {
  const { employeeId, employeeIds, accessLevelId, accessLevelIds, areaId, areaIds } = req.body;
  const empIds = Array.isArray(employeeIds) && employeeIds.length ? employeeIds : (employeeId ? [employeeId] : []);
  const arIds  = Array.isArray(areaIds) && areaIds.length ? areaIds : [areaId || null];
  if (!empIds.length) return res.status(400).json({ error:'employeeId(s) required' });
  try {
    const pickedIds = Array.isArray(accessLevelIds) && accessLevelIds.length
      ? accessLevelIds.map(Number)
      : (accessLevelId ? [Number(accessLevelId)] : []);
    let saved = 0, syncedDevices = 0, lastRow = null;
    for (const empId of empIds) {
      for (const arId of arIds) {
        // IS NOT DISTINCT FROM (not =) so a NULL area_id matches its own kind —
        // plain `=` never matches NULL, which would leave stale rows behind.
        await pool.query(
          `DELETE FROM zkteco_person_access WHERE employee_id=$1 AND area_id IS NOT DISTINCT FROM $2`,
          [empId, arId || null]
        );
        if (pickedIds.length) {
          for (const lvId of pickedIds) {
            const { rows } = await pool.query(
              `INSERT INTO zkteco_person_access (employee_id, access_level_id, timezone_id, area_id)
               VALUES ($1,$2,NULL,$3) RETURNING *`,
              [empId, lvId, arId || null]
            );
            saved++;
            lastRow = rows[0];
          }
        } else {
          saved++; // "no restriction" — row intentionally absent, resolveGrpForEmployee falls back to Unrestricted
        }
      }
      const grp = await resolveGrpForEmployee(empId);
      syncedDevices += await syncPersonToAreaDevices(empId, arIds[0] || null, grp);
    }
    res.status(201).json({ ...lastRow, saved, syncedDevices });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/person-access/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM zkteco_person_access WHERE id=$1', [req.params.id]);
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// Wipe ALL access-level rows for one employee — used before re-saving their
// full selection from the "Access Level" multi-select, so deselected levels
// and stale duplicates (NULL area_id rows never collide on the UNIQUE
// (employee_id, area_id) constraint, since NULL <> NULL in Postgres) don't
// pile up and get picked arbitrarily by resolveGrpForEmployee().
router.delete('/person-access/employee/:employeeId', async (req, res) => {
  try {
    await pool.query('DELETE FROM zkteco_person_access WHERE employee_id=$1', [req.params.employeeId]);
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  ACCESS BY DEPARTMENT
// ═══════════════════════════════════════════════════════

router.get('/dept-access', async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT da.*,
             al.name AS level_name, tz.name AS timezone_name, za.name AS area_name,
             COUNT(u.id)::int AS member_count
      FROM   zkteco_dept_access da
      LEFT   JOIN zkteco_access_levels al ON al.id = da.access_level_id
      LEFT   JOIN zkteco_timezones     tz ON tz.id = da.timezone_id
      LEFT   JOIN zkteco_areas         za ON za.id = da.area_id
      LEFT   JOIN users u ON LOWER(TRIM(u.department)) = LOWER(TRIM(da.department))
      GROUP  BY da.id, al.name, tz.name, za.name
      ORDER  BY da.department
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/dept-access', async (req, res) => {
  const { department, accessLevelId, timezoneId, areaId } = req.body;
  if (!department) return res.status(400).json({ error:'department required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_dept_access (department, access_level_id, timezone_id, area_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (department, area_id) DO UPDATE SET
         access_level_id=$2, timezone_id=$3
       RETURNING *`,
      [department, accessLevelId||null, timezoneId||null, areaId||null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/dept-access/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM zkteco_dept_access WHERE id=$1', [req.params.id]);
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

// ═══════════════════════════════════════════════════════
//  EXPORT / IMPORT USERS (cross-device migration)
// ═══════════════════════════════════════════════════════

// Export all users + FP templates for one device (or all devices) as JSON
// Usage: GET /api/zkteco/export-users?sn=GED7240400055
router.get('/export-users', async (req, res) => {
  const { sn } = req.query;
  try {
    const userRows = sn
      ? (await pool.query('SELECT * FROM zkteco_users WHERE device_sn=$1 ORDER BY pin', [sn])).rows
      : (await pool.query('SELECT * FROM zkteco_users ORDER BY device_sn, pin')).rows;

    const users = [];
    for (const u of userRows) {
      const fpRows = (await pool.query(
        `SELECT finger_id, template_size, valid, template_data
         FROM zkteco_fingerprints WHERE device_sn=$1 AND pin=$2 ORDER BY finger_id`,
        [u.device_sn, u.pin]
      )).rows;
      users.push({
        pin          : u.pin,
        name         : u.name         || '',
        privilege    : u.privilege    || 0,
        card         : u.card_no      || '',
        passwd       : u.passwd       || '',
        fpTemplates  : fpRows.map(f => ({
          fid      : f.finger_id,
          size     : f.template_size,
          valid    : f.valid ?? 1,
          template : f.template_data,   // null if no backup
        })),
        facePhoto          : u.face_photo || null,
        originalDeviceSn   : u.device_sn,
      });
    }

    const filename = `users_${sn || 'all'}_${new Date().toISOString().slice(0,10)}.json`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.json({
      exportedAt : new Date().toISOString(),
      sourceSn   : sn || null,
      userCount  : users.length,
      users,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Import users JSON + push ALL stored users+FP templates to a target device
// Body: { users: [ { pin, name, privilege, card, passwd, fpTemplates, facePhoto } ] }
router.post('/devices/:id/import-users', async (req, res) => {
  const { users } = req.body;
  if (!Array.isArray(users)) return res.status(400).json({ error: 'users array required' });
  try {
    const sn = await getSnById(req.params.id);
    let userCount = 0, fpCount = 0;

    for (const u of users) {
      if (!u.pin) continue;

      // Upsert into zkteco_users for this target device
      await pool.query(
        `INSERT INTO zkteco_users (device_sn, pin, name, privilege, card_no, passwd, last_sync)
         VALUES ($1,$2,$3,$4,$5,$6,NOW())
         ON CONFLICT (device_sn, pin) DO UPDATE SET
           name=$3, privilege=$4, card_no=$5, passwd=$6, last_sync=NOW()`,
        [sn, u.pin, u.name||'', u.privilege||0, u.card||'0', u.passwd||null]
      );

      // Queue DATA UPDATE USERINFO
      const uParams = buildUserInfoParams({
        pin: u.pin, name: u.name||'', privilege: u.privilege||0,
        passwd: u.passwd||'', card: u.card||'',
      });
      await queueCommand(sn, 'DATA UPDATE USERINFO', uParams);
      userCount++;

      // Upsert FP templates and queue DATA UPDATE FINGERTMP
      for (const fp of u.fpTemplates || []) {
        if (!fp.template) continue;
        await pool.query(
          `INSERT INTO zkteco_fingerprints (device_sn, pin, finger_id, template_size, valid, template_data, enrolled_at)
           VALUES ($1,$2,$3,$4,$5,$6,NOW())
           ON CONFLICT (device_sn, pin, finger_id) DO UPDATE SET
             template_size=EXCLUDED.template_size, valid=EXCLUDED.valid,
             template_data=EXCLUDED.template_data, enrolled_at=NOW()`,
          [sn, u.pin, fp.fid, fp.size||0, fp.valid??1, fp.template]
        );
        await queueCommand(sn, 'DATA UPDATE FINGERTMP',
          `PIN=${u.pin}\tFID=${fp.fid}\tSize=${fp.size||0}\tValid=${fp.valid??1}\tTMP=${fp.template}`
        );
        fpCount++;
      }
    }

    res.json({ ok: true, sn, userCount, fpCount,
      message: `${userCount} users + ${fpCount} FP templates queued for "${sn}"` });
  } catch (err) { res.status(err.status||500).json({ error: err.message }); }
});

// Push ALL users already stored in DB for a device back to that device
// Useful after a device reset or to push to a second device in the same area
router.post('/devices/:id/push-stored-users', async (req, res) => {
  try {
    const sn = await getSnById(req.params.id);
    const users = (await pool.query(
      'SELECT * FROM zkteco_users WHERE device_sn=$1', [sn]
    )).rows;

    let userCount = 0, fpCount = 0;
    for (const u of users) {
      const uParams = buildUserInfoParams({
        pin: u.pin, name: u.name||'', privilege: u.privilege||0,
        passwd: u.passwd||'', card: u.card_no||'',
      });
      await queueCommand(sn, 'DATA UPDATE USERINFO', uParams);
      userCount++;

      const fps = (await pool.query(
        `SELECT * FROM zkteco_fingerprints WHERE device_sn=$1 AND pin=$2 AND template_data IS NOT NULL`,
        [sn, u.pin]
      )).rows;
      for (const fp of fps) {
        await queueCommand(sn, 'DATA UPDATE FINGERTMP',
          `PIN=${fp.pin}\tFID=${fp.finger_id}\tSize=${fp.template_size}\tValid=${fp.valid||1}\tTMP=${fp.template_data}`
        );
        fpCount++;
      }
    }
    res.json({ ok: true, sn, userCount, fpCount,
      message: `${userCount} users + ${fpCount} FP templates re-queued` });
  } catch (err) { res.status(err.status||500).json({ error: err.message }); }
});

// ── Push ALL access rules (AccTimeZone + AccGroup + AccHoliday) to one device ──
// Triggered by "Push Access Rules to Device" button in Access Rule UI
router.post('/devices/:id/push-access-rules', async (req, res) => {
  try {
    const sn = await getSnById(req.params.id);

    // Push all AccTimeZone records
    const { rows: tzRows } = await pool.query('SELECT * FROM zkteco_timezones ORDER BY id');
    for (const tz of tzRows) {
      await queueCommand(sn, 'DATA UPDATE AccTimeZone', buildAccTimeZoneParams(tz));
    }

    // Push all AccGroup records
    const { rows: lvRows } = await pool.query('SELECT * FROM zkteco_access_levels ORDER BY id');
    for (const lv of lvRows) {
      await queueCommand(sn, 'DATA UPDATE AccGroup', await buildAccGroupParams(lv));
    }

    // Push all AccHoliday records
    const { rows: hRows } = await pool.query('SELECT * FROM zkteco_acc_holidays ORDER BY id');
    for (const h of hRows) {
      const tzId = h.timezone_id || 1;
      await queueCommand(sn, 'DATA UPDATE AccHoliday',
        `UID=${h.id}\tHolidayName=${h.holiday_name}\tStartDate=${h.start_date}\tEndDate=${h.end_date}\tTimeZone=${tzId}`
      );
    }

    console.log(`[ZK API] Push Access Rules: ${sn} — ${tzRows.length} TZ + ${lvRows.length} Groups + ${hRows.length} Holidays`);
    res.json({
      ok: true, sn,
      timezones: tzRows.length, groups: lvRows.length,
      holidays: hRows.length,
    });
  } catch (err) { res.status(err.status||500).json({ error: err.message }); }
});

// ═══════════════════════════════════════════════════════
//  ACC HOLIDAYS — DATA UPDATE AccHoliday
// ═══════════════════════════════════════════════════════

router.get('/acc-holidays', async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT h.*, tz.name AS timezone_name
      FROM   zkteco_acc_holidays h
      LEFT   JOIN zkteco_timezones tz ON tz.id = h.timezone_id
      ORDER  BY h.start_date, h.id
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.post('/acc-holidays', async (req, res) => {
  const { holidayName, startDate, endDate, timezoneId, remarks } = req.body;
  if (!holidayName || !startDate || !endDate)
    return res.status(400).json({ error:'holidayName, startDate, endDate required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO zkteco_acc_holidays (holiday_name,start_date,end_date,timezone_id,remarks)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [holidayName, startDate, endDate, timezoneId||null, remarks||null]
    );
    // Push to all active devices
    const { rows: devices } = await pool.query(
      `SELECT serial_number FROM zkteco_devices WHERE active=TRUE AND serial_number IS NOT NULL`
    );
    const h = rows[0];
    for (const d of devices) {
      await queueCommand(d.serial_number, 'DATA UPDATE AccHoliday',
        `UID=${h.id}\tHolidayName=${h.holiday_name}\tStartDate=${h.start_date}\tEndDate=${h.end_date}\tTimeZone=${h.timezone_id||1}`
      );
    }
    res.status(201).json({ ...rows[0], pushedToDevices: devices.length });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.put('/acc-holidays/:id', async (req, res) => {
  const { holidayName, startDate, endDate, timezoneId, remarks } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE zkteco_acc_holidays SET
         holiday_name=COALESCE($1,holiday_name), start_date=COALESCE($2,start_date),
         end_date=COALESCE($3,end_date), timezone_id=$4, remarks=COALESCE($5,remarks)
       WHERE id=$6 RETURNING *`,
      [holidayName, startDate, endDate, timezoneId||null, remarks, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error:'Not found' });
    const h = rows[0];
    const { rows: devices } = await pool.query(
      `SELECT serial_number FROM zkteco_devices WHERE active=TRUE AND serial_number IS NOT NULL`
    );
    for (const d of devices) {
      await queueCommand(d.serial_number, 'DATA UPDATE AccHoliday',
        `UID=${h.id}\tHolidayName=${h.holiday_name}\tStartDate=${h.start_date}\tEndDate=${h.end_date}\tTimeZone=${h.timezone_id||1}`
      );
    }
    res.json({ ...rows[0], pushedToDevices: devices.length });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.delete('/acc-holidays/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM zkteco_acc_holidays WHERE id=$1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error:'Not found' });
    res.json({ ok:true });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

router.get('/stats', async (_req, res) => {
  try {
    const [devRes,logRes,cmdRes,usrRes,fpRes]=await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE active)::int AS active FROM zkteco_devices'),
      pool.query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE check_time>=NOW()-INTERVAL '24 hours')::int AS today FROM zkteco_attendance_logs`),
      pool.query(`SELECT COUNT(*) FILTER(WHERE status='PENDING')::int AS pending FROM zkteco_commands`),
      pool.query('SELECT COUNT(*)::int AS total FROM zkteco_users'),
      pool.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER(WHERE template_data IS NOT NULL)::int AS with_template FROM zkteco_fingerprints'),
    ]);
    res.json({
      devices  : devRes.rows[0],
      logs     : logRes.rows[0],
      commands : cmdRes.rows[0],
      users    : usrRes.rows[0],
      fingerprints: fpRes.rows[0],
    });
  } catch (err) { res.status(500).json({ error:err.message }); }
});

export default router;
