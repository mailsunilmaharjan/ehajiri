// The duty of a staff member on a day with no duty roster: the shift set on the staff record,
// else the company's Default Shift. Same precedence as the attendance reports on the server.
export const unrosteredShift = (employee, shifts) =>
  (shifts || []).find((s) => employee?.shift && s.code === employee.shift)
  || (shifts || []).find((s) => s.makeDefault)
  || null;
