# Coral Harmony HRMS - Focused Final Update

Included changes:
- Leave Management calendar grid adjusted for full-month compact view with internal grid scrolling.
- Removed Leave Heatmap.
- Removed Leave Approval Timeline.
- Manager Portal: removed Team Attendance Today and added Leave Load Calendar.
- Probation leave workflow: manager sees warning and can Approve as LOP or Reject.
- Leave approval validates balance before approval and avoids false approval messages.
- FL remains Festival Leave; CO remains Comp Off; WO remains Week Off.
- Excel import updates employee/date attendance records only; previous months are not deleted.
- Attendance grid employee column adjusted: full name on first line, EMP ID on second line.
- Settings backup tab includes Backup Email and Send Backup Now.
- Employee popup, custom department/designation, daily backup, import/export, joined date and no-hover fixes retained.

Important:
- Your live data is stored in coral_marine.db.
- After importing Excel, make a backup copy of coral_marine.db.
- Do not delete old ZIPs/DB files until this version is verified with your real Excel.
