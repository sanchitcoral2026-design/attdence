# Import / Export Real App Fix

Updated items:

- Fixed missing local Excel library route: `/vendor/xlsx.full.min.js` now loads from `node_modules/xlsx/dist/xlsx.full.min.js` after `npm install`.
- Import now fails with a clear message if Excel library is not loaded.
- Employee export downloads Excel `.xlsx` when the library is available; CSV fallback remains only if Excel library is missing.
- Monthly attendance export downloads Excel `.xlsx` when the library is available; CSV fallback remains only if Excel library is missing.
- Employee cards show `Joined Date` clearly.

Important:

- Run `npm install` once after extracting the ZIP.
- Keep your real `coral_marine.db` file and replace the blank/sample database with it.
- Do not import test/sample Excel into the live database.
