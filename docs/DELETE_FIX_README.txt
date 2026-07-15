DELETE FIX APPLIED
==================

Issue:
- Employee delete was only updating status='Inactive'.
- The employee row remained inside coral_marine.db SQLite database.

Fix:
- DELETE /api/employees/:id now performs a hard delete from SQLite.
- Related child records are deleted first:
  attendance, leave_balances, leave_requests, approvals, comp_off_earnings, sunday_leave_adjustments.
- Frontend now refreshes employees from backend after delete to confirm SQLite deletion.

Run:
  npm install
  npm start

Open:
  http://localhost:3000
