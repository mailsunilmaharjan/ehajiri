/* Balance shown at the right of each row in a leave-type dropdown. */
const LeaveBalanceTag = ({ info }) => {
  const available = info?.available || 0;
  return (
    <span style={{ display:'flex', flexDirection:'column', alignItems:'flex-end', whiteSpace:'nowrap' }}>
      <span style={{ fontSize:12, fontWeight:700, color: available > 0 ? '#065f46' : '#9ca3af' }}>{available} days</span>
      {info?.pending > 0 && <span style={{ fontSize:10.5, color:'#b45309' }}>{info.pending} pending</span>}
    </span>
  );
};

export default LeaveBalanceTag;
