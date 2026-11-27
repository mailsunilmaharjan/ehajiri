// Staff drop-down search by Attendance Device ID.
// Most drop-downs only receive { value, label } options, so the staff list is registered once here
// (DataContext) and an option is matched to its staff member by id and/or name.

let byId = new Map();     // staff id → { name, deviceId }
let byName = new Map();   // lower-case name → [deviceId, …]

const clean = (s) => String(s ?? '').trim().toLowerCase();

export function setStaffDirectory(employees) {
  byId = new Map(); byName = new Map();
  for (const e of employees || []) {
    const name = clean(e.fullName || e.full_name);
    const deviceId = clean(e.deviceId ?? e.device_id);
    if (!name || !deviceId) continue;
    byId.set(String(e.id), { name, deviceId });
    byName.set(name, [...(byName.get(name) || []), deviceId]);
  }
}

// "Ram Thapa (EMP01)", "Ram Thapa — Admin — 12", "Ram Thapa [12]" → "ram thapa"
const nameOf = (label) => clean(String(label ?? '').split(/\s*(?:\(|\[|\||\n| — | – | - )/)[0]);

/** Attendance Device ID(s) of the staff member an option stands for ([] when it is not a staff option). */
function deviceIdsFor(label, value) {
  const name = nameOf(label), full = clean(label);
  const hit = byId.get(String(value));
  if (hit && (hit.name === name || hit.name === full)) return [hit.deviceId];
  return byName.get(full) || byName.get(name) || [];
}

/** True when the option's text contains the search, or its staff member's Device ID does. */
export function matchesStaffSearch(search, label, value) {
  const q = String(search ?? '').toLowerCase();
  if (!q) return true;
  if (String(label ?? '').toLowerCase().includes(q)) return true;
  const id = q.trim();
  return !!id && deviceIdsFor(label, value).some((d) => d.includes(id));
}

/** Device ID test for lists that hold the staff records themselves. */
export const matchesDeviceId = (employee, search) => {
  const q = clean(search);
  return !!q && clean(employee?.deviceId ?? employee?.device_id).includes(q);
};
