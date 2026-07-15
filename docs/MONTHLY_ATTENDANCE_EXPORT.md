# Monthly Attendance Export

The Attendance page Export button now creates a monthly matrix CSV for the selected month/year.

Column order:
Employee ID | Employee Name | Department | Designation | 01-Mon | 02-Mon | ... | Last Day | Present Count | Absent Count | Half Day Count | CL Used | EL Used | Comp Off Used | LOP Count | Week Off Count | Holiday Count | Total Marked

The CSV opens directly in Microsoft Excel. Attendance data is read from SQLite and remains saved in the app database after import.

Probation update:
- Monthly attendance CSV now includes Joining Date, Employment Status, and Leave Eligible From before date columns.
