# Attendance Lag + Auto Save Fix

Updated attendance grid behaviour:

- Manual attendance cell changes now auto-save immediately to SQLite.
- Refreshing the browser after marking attendance will keep saved changes.
- Restarting the same app/database will keep saved changes.
- Cell update logic was optimized to replace only the changed attendance record instead of rebuilding the full list.
- Heavy mouse-move tooltip updates were removed to reduce lag in the attendance grid.

Important for keeping old data:

- Do not delete or overwrite `coral_marine.db`.
- When updating an existing installation, replace app files only and keep the existing database file.
- If using a fresh ZIP folder, copy your old `coral_marine.db` into the new project folder before starting the server.
