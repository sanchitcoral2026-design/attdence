Coral Marine Workforce Management - Fixed Version

Main fixes applied:
1. Frontend login now calls backend /api/login and receives real session cookie.
2. API calls now send same-origin credentials so protected routes work.
3. Backend data loads only after successful login.
4. Add/Edit employee now saves to SQLite first, then updates the screen.
5. Delete employee uses authenticated DELETE request.
6. Excel employee/attendance/leave import calls include authentication cookie.
7. JSON parsing is safer and avoids confusing "Unexpected token <" errors.
8. Employee bulk import accepts joinDate and defaults blank department/designation to General/Employee.

Start command:
npm install
npm start

Open:
http://localhost:3000

Login:
admin / password-from-env
or
admin / password-from-env
