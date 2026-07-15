-- ============================================================
--  CORAL MARINE SERVICES — WORKFORCE MANAGEMENT SYSTEM
--  SQLite Version — works directly in VS Code with SQLite extension
-- ============================================================

PRAGMA foreign_keys = OFF;

-- Drop existing tables if re-running
DROP TABLE IF EXISTS settings;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS leave_requests;
DROP TABLE IF EXISTS leave_balances;
DROP TABLE IF EXISTS approvals;
DROP TABLE IF EXISTS attendance;
DROP TABLE IF EXISTS employees;
DROP TABLE IF EXISTS designations;
DROP TABLE IF EXISTS departments;
DROP TABLE IF EXISTS users;

PRAGMA foreign_keys = ON;

-- ============================================================
-- 1. DEPARTMENTS
-- ============================================================
CREATE TABLE departments (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    name       TEXT     NOT NULL UNIQUE,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 2. DESIGNATIONS
-- ============================================================
CREATE TABLE designations (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    title      TEXT     NOT NULL UNIQUE,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 3. USERS
-- ============================================================
CREATE TABLE users (
    id              INTEGER  PRIMARY KEY AUTOINCREMENT,
    username        TEXT     NOT NULL UNIQUE,
    password_hash   TEXT     NOT NULL,
    full_name       TEXT     NOT NULL,
    email           TEXT     NOT NULL UNIQUE,
    role            TEXT     NOT NULL DEFAULT 'viewer'
                             CHECK(role IN ('admin','manager','viewer')),
    two_factor      INTEGER  NOT NULL DEFAULT 0,
    session_timeout INTEGER  NOT NULL DEFAULT 30,
    created_at      DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 4. EMPLOYEES
-- ============================================================
CREATE TABLE employees (
    id             TEXT     PRIMARY KEY,
    name           TEXT     NOT NULL,
    department_id  INTEGER  NOT NULL REFERENCES departments(id),
    designation_id INTEGER  NOT NULL REFERENCES designations(id),
    status         TEXT     NOT NULL DEFAULT 'Active'
                            CHECK(status IN ('Active','Inactive')),
    join_date      DATE,
    phone          TEXT,
    email          TEXT,
    created_at     DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at     DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 5. ATTENDANCE
-- ============================================================
CREATE TABLE attendance (
    rec_id     INTEGER  PRIMARY KEY AUTOINCREMENT,
    emp_id     TEXT     NOT NULL REFERENCES employees(id),
    att_date   DATE     NOT NULL,
    check_in   TEXT,
    check_out  TEXT,
    status     TEXT     NOT NULL
                        CHECK(status IN (
                            'Present','Absent','Late','Half Day',
                            'Casual Leave','Emergency Leave','Sick Leave','Earned Leave','Paid Leave',
                            'Unpaid Leave','WFH','Comp Off'
                        )),
    source     TEXT     NOT NULL DEFAULT 'Manual'
                        CHECK(source IN (
                            'Biometric','Manual','Excel Upload','System',''
                        )),
    created_at DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
    UNIQUE(emp_id, att_date)
);

-- ============================================================
-- 6. APPROVALS
-- ============================================================
CREATE TABLE approvals (
    id           TEXT     PRIMARY KEY,
    emp_id       TEXT     NOT NULL REFERENCES employees(id),
    emp_name     TEXT     NOT NULL,
    type         TEXT     NOT NULL
                          CHECK(type IN (
                              'Leave Request','Attendance Correction',
                              'WFH Request','Comp-Off Request'
                          )),
    leave_type   TEXT,
    start_date   DATE,
    end_date     DATE,
    half_day     INTEGER  NOT NULL DEFAULT 0
                          CHECK(half_day IN (0,1)),
    leave_days   REAL,
    request_date DATE,
    from_val     TEXT,
    to_val       TEXT,
    reason       TEXT,
    status       TEXT     NOT NULL DEFAULT 'Pending'
                          CHECK(status IN ('Pending','Approved','Rejected')),
    reject_reason TEXT,
    submitted    DATE,
    processed_by TEXT,
    processed_at DATETIME,
    created_at   DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 7. LEAVE BALANCES
-- ============================================================
CREATE TABLE leave_balances (
    id          INTEGER  PRIMARY KEY AUTOINCREMENT,
    emp_id      TEXT     NOT NULL REFERENCES employees(id),
    leave_type  TEXT     NOT NULL
                        CHECK(leave_type IN ('Casual Leave','Emergency Leave','Sick Leave','Earned Leave','Paid Leave')),
    year        INTEGER  NOT NULL,
    allocated   REAL     NOT NULL DEFAULT 0,
    used        REAL     NOT NULL DEFAULT 0,
    available   REAL     NOT NULL DEFAULT 0,
    updated_at  DATETIME NOT NULL DEFAULT (datetime('now')),
    UNIQUE(emp_id, leave_type, year)
);

-- ============================================================
-- 8. LEAVE REQUESTS
-- ============================================================
CREATE TABLE leave_requests (
    id           TEXT     PRIMARY KEY,
    emp_id       TEXT     NOT NULL REFERENCES employees(id),
    emp_name     TEXT     NOT NULL,
    leave_type   TEXT     NOT NULL
                        CHECK(leave_type IN ('Casual Leave','Emergency Leave','Sick Leave','Earned Leave','Paid Leave')),
    start_date   DATE     NOT NULL,
    end_date     DATE     NOT NULL,
    half_day     INTEGER  NOT NULL DEFAULT 0
                        CHECK(half_day IN (0,1)),
    days_requested REAL   NOT NULL,
    reason       TEXT,
    status       TEXT     NOT NULL DEFAULT 'Pending'
                        CHECK(status IN ('Pending','Approved','Rejected')),
    reject_reason TEXT,
    submitted    DATE,
    processed_by TEXT,
    processed_at DATETIME,
    created_at   DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 9. AUDIT LOGS
-- ============================================================
CREATE TABLE audit_logs (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    actor      TEXT     NOT NULL,
    action     TEXT     NOT NULL,
    type       TEXT     NOT NULL
                        CHECK(type IN (
                            'create','update','delete','login','approval'
                        )),
    target     TEXT,
    old_val    TEXT,
    new_val    TEXT,
    ip_address TEXT,
    logged_at  DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 8. SETTINGS
-- ============================================================
CREATE TABLE settings (
    setting_key   TEXT     PRIMARY KEY,
    setting_value TEXT     NOT NULL,
    updated_by    TEXT,
    updated_at    DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- 9. VIEWS
-- ============================================================
CREATE VIEW v_employees AS
SELECT
    e.id,
    e.name,
    d.name    AS department,
    g.title   AS designation,
    e.status,
    e.join_date,
    e.phone,
    e.email,
    e.created_at,
    e.updated_at
FROM employees    e
JOIN departments  d ON d.id = e.department_id
JOIN designations g ON g.id = e.designation_id;

CREATE VIEW v_today_attendance AS
SELECT
    a.emp_id,
    e.name   AS employee_name,
    d.name   AS department,
    a.att_date,
    a.check_in,
    a.check_out,
    a.status,
    a.source
FROM attendance  a
JOIN employees   e ON e.id = a.emp_id
JOIN departments d ON d.id = e.department_id
WHERE a.att_date = date('now');

CREATE VIEW v_pending_approvals AS
SELECT
    ap.id,
    ap.emp_id,
    ap.emp_name,
    d.name  AS department,
    ap.type,
    ap.request_date,
    ap.leave_type,
    ap.start_date,
    ap.end_date,
    ap.half_day,
    ap.leave_days,
    ap.from_val,
    ap.to_val,
    ap.reason,
    ap.status,
    ap.submitted
FROM approvals   ap
JOIN employees   e ON e.id  = ap.emp_id
JOIN departments d ON d.id  = e.department_id
WHERE ap.status = 'Pending';

CREATE VIEW v_leave_requests AS
SELECT
    lr.id,
    lr.emp_id,
    e.name          AS emp_name,
    d.name          AS department,
    lr.leave_type,
    lr.start_date,
    lr.end_date,
    lr.half_day,
    lr.days_requested,
    lr.reason,
    lr.status,
    lr.submitted,
    lr.processed_by,
    lr.processed_at
FROM leave_requests lr
JOIN employees    e ON e.id = lr.emp_id
JOIN departments  d ON d.id = e.department_id;

CREATE VIEW v_employee_leave_balances AS
SELECT
    lb.emp_id,
    e.name          AS emp_name,
    d.name          AS department,
    lb.leave_type,
    lb.year,
    lb.allocated,
    lb.used,
    lb.available,
    lb.updated_at
FROM leave_balances lb
JOIN employees        e ON e.id = lb.emp_id
JOIN departments      d ON d.id = e.department_id;

-- ============================================================
-- SEED DATA
-- ============================================================

-- S1. DEPARTMENTS
INSERT INTO departments (name) VALUES
  ('Production'),
  ('Quality'),
  ('Maintenance'),
  ('Stores'),
  ('HR'),
  ('Finance'),
  ('IT'),
  ('Operations');

-- S2. DESIGNATIONS
INSERT INTO designations (title) VALUES
  ('Senior Executive'),
  ('Executive'),
  ('Team Lead'),
  ('Manager'),
  ('Analyst'),
  ('Coordinator'),
  ('Supervisor'),
  ('Officer');

-- S3. ADMIN USER
INSERT INTO users (username, password_hash, full_name, email, role) VALUES
  ('admin', '$2b$12$placeholder_bcrypt_hash_here', 'Swapnil Coral', 'admin@company.com', 'admin');

-- S4. EMPLOYEES (56 records)
-- dept:  1=Production 2=Quality 3=Maintenance 4=Stores 5=HR 6=Finance 7=IT 8=Operations
-- desig: 1=Senior Executive 2=Executive 3=Team Lead 4=Manager 5=Analyst 6=Coordinator 7=Supervisor 8=Officer
INSERT INTO employees (id, name, department_id, designation_id, status, join_date, phone, email) VALUES
  ('EMP001', 'Sanchit Dalvi',          1, 3, 'Active',   '2021-03-15', '9876543210', 'sanchit@coral.com'),
  ('EMP002', 'Priya Nair',             2, 1, 'Active',   '2020-07-01', '9876543211', 'priya@coral.com'),
  ('EMP003', 'Rohan Patel',            3, 2, 'Active',   '2022-01-10', '9876543212', 'rohan@coral.com'),
  ('EMP004', 'Sneha Iyer',             5, 4, 'Active',   '2019-11-20', '9876543213', 'sneha@coral.com'),
  ('EMP005', 'Vikram Singh',           8, 7, 'Active',   '2021-09-05', '9876543214', 'vikram@coral.com'),
  ('EMP006', 'Neha Joshi',             6, 5, 'Active',   '2022-04-18', '9876543215', 'neha@coral.com'),
  ('EMP007', 'Imran Khan',             7, 8, 'Active',   '2020-12-01', '9876543216', 'imran@coral.com'),
  ('EMP008', 'Kavita Rao',             4, 6, 'Inactive', '2018-06-14', '9876543217', 'kavita@coral.com'),
  ('EMP009', 'Swapnil H. Pawar',       1, 2, 'Active',   '2021-02-28', '9876543218', 'swapnil.p@coral.com'),
  ('EMP010', 'Priyanka R. Surve',      2, 1, 'Active',   '2022-06-10', '9876543219', 'priyanka@coral.com'),
  ('EMP011', 'Shraddha D. Patil',      5, 2, 'Active',   '2023-01-02', '9876543220', 'shraddha@coral.com'),
  ('EMP012', 'Pranali S. Pawar',       8, 6, 'Active',   '2022-08-15', '9876543221', 'pranali@coral.com'),
  ('EMP013', 'Prachi Ghadi',           6, 5, 'Active',   '2021-05-22', '9876543222', 'prachi@coral.com'),
  ('EMP014', 'Asmita Ghadigaonkar',    3, 8, 'Active',   '2020-09-17', '9876543223', 'asmita@coral.com'),
  ('EMP015', 'Kashish Tambe',          1, 2, 'Active',   '2023-03-07', '9876543224', 'kashish@coral.com'),
  ('EMP016', 'Neha Juvatkar',          2, 6, 'Active',   '2021-11-30', '9876543225', 'neha.j@coral.com'),
  ('EMP017', 'Pooja J',                4, 2, 'Active',   '2022-02-14', '9876543226', 'pooja@coral.com'),
  ('EMP018', 'Vidya Patil',            7, 5, 'Active',   '2020-04-01', '9876543227', 'vidya@coral.com'),
  ('EMP019', 'Ved Chavan',             8, 7, 'Active',   '2021-07-19', '9876543228', 'ved@coral.com'),
  ('EMP020', 'Suman Jaiswal',          5, 1, 'Active',   '2019-12-03', '9876543229', 'suman@coral.com'),
  ('EMP021', 'Kavita G. Sudar',        6, 3, 'Active',   '2018-10-22', '9876543230', 'kavita.g@coral.com'),
  ('EMP022', 'Surekha Parate',         1, 2, 'Active',   '2023-04-11', '9876543231', 'surekha@coral.com'),
  ('EMP023', 'Aditya Jogale',          3, 8, 'Active',   '2022-10-05', '9876543232', 'aditya@coral.com'),
  ('EMP024', 'Sakshi Bendkhale',       2, 5, 'Active',   '2021-08-26', '9876543233', 'sakshi@coral.com'),
  ('EMP025', 'Jyoti Patil',            4, 6, 'Active',   '2020-03-15', '9876543234', 'jyoti@coral.com'),
  ('EMP026', 'Tejasawini Dabholkar',   8, 2, 'Active',   '2022-07-08', '9876543235', 'tejasawini@coral.com'),
  ('EMP027', 'Ashok Bell',             1, 7, 'Active',   '2019-05-20', '9876543236', 'ashok@coral.com'),
  ('EMP028', 'Pradeep Vyas',           7, 3, 'Active',   '2021-01-14', '9876543237', 'pradeep@coral.com'),
  ('EMP029', 'Samiksha Uke',           5, 2, 'Active',   '2023-06-01', '9876543238', 'samiksha@coral.com'),
  ('EMP030', 'Sonali Pejye',           6, 8, 'Active',   '2022-11-18', '9876543239', 'sonali@coral.com'),
  ('EMP031', 'Swapnil Madkaikar',      3, 1, 'Active',   '2020-08-09', '9876543240', 'swapnil.m@coral.com'),
  ('EMP032', 'Lakhan G Manjarekar',    1, 2, 'Active',   '2022-05-23', '9876543241', 'lakhan@coral.com'),
  ('EMP033', 'Danish Khan',            2, 6, 'Active',   '2021-04-12', '9876543242', 'danish@coral.com'),
  ('EMP034', 'Siddheshwar Yadav',      4, 5, 'Active',   '2020-01-27', '9876543243', 'siddheshwar@coral.com'),
  ('EMP035', 'Apoorva',                8, 2, 'Active',   '2023-02-08', '9876543244', 'apoorva@coral.com'),
  ('EMP036', 'Khizar Nadkar',          7, 8, 'Active',   '2022-09-30', '9876543245', 'khizar@coral.com'),
  ('EMP037', 'Gagandeep Singh',        6, 5, 'Active',   '2021-10-17', '9876543246', 'gagandeep@coral.com'),
  ('EMP038', 'Satya Santra',           5, 1, 'Active',   '2020-06-11', '9876543247', 'satya@coral.com'),
  ('EMP039', 'Satyam Pandey',          1, 3, 'Active',   '2019-08-25', '9876543248', 'satyam@coral.com'),
  ('EMP040', 'Sahil Padwal',           3, 2, 'Active',   '2022-12-20', '9876543249', 'sahil@coral.com'),
  ('EMP041', 'Vijay Chavan',           8, 7, 'Active',   '2021-06-03', '9876543250', 'vijay@coral.com'),
  ('EMP042', 'Kajal Yadav',            2, 2, 'Active',   '2023-05-14', '9876543251', 'kajal@coral.com'),
  ('EMP043', 'Komal Jadhav',           4, 6, 'Active',   '2022-03-28', '9876543252', 'komal@coral.com'),
  ('EMP044', 'Aniket Sawant',          6, 8, 'Active',   '2020-10-06', '9876543253', 'aniket@coral.com'),
  ('EMP045', 'Prakash Sawant',         7, 5, 'Active',   '2021-03-22', '9876543254', 'prakash@coral.com'),
  ('EMP046', 'Shruti Chavan',          1, 2, 'Active',   '2022-01-31', '9876543255', 'shruti.c@coral.com'),
  ('EMP047', 'Sayali Padwal',          5, 1, 'Active',   '2019-11-08', '9876543256', 'sayali@coral.com'),
  ('EMP048', 'Prathmesh Rale',         3, 8, 'Active',   '2023-04-25', '9876543257', 'prathmesh@coral.com'),
  ('EMP049', 'Sanchit Davi',           8, 6, 'Active',   '2022-07-12', '9876543258', 'sanchit.d@coral.com'),
  ('EMP050', 'Pritam',                 2, 2, 'Active',   '2021-09-29', '9876543259', 'pritam@coral.com'),
  ('EMP051', 'Mansi Kadam',            6, 3, 'Active',   '2020-05-18', '9876543260', 'mansi@coral.com'),
  ('EMP052', 'Ujala Shrivastava',      7, 5, 'Active',   '2022-11-04', '9876543261', 'ujala@coral.com'),
  ('EMP053', 'Shruti S. Kamble',       4, 2, 'Active',   '2023-01-16', '9876543262', 'shruti.k@coral.com'),
  ('EMP054', 'Madhuri S. Kengar',      1, 1, 'Active',   '2021-07-07', '9876543263', 'madhuri@coral.com'),
  ('EMP055', 'Shruti Palande',         5, 8, 'Active',   '2022-04-02', '9876543264', 'shruti.p@coral.com'),
  ('EMP056', 'Ganesh Gole',            3, 7, 'Active',   '2020-02-19', '9876543265', 'ganesh@coral.com');

-- S5. ATTENDANCE RECORDS
INSERT INTO attendance (emp_id, att_date, check_in, check_out, status, source) VALUES
  ('EMP001', '2026-06-08', '08:55', '17:35', 'Present',    'Biometric'),
  ('EMP002', '2026-06-08', '09:02', '17:40', 'Present',    'Biometric'),
  ('EMP003', '2026-06-08', '09:35', '17:50', 'Late',       'Biometric'),
  ('EMP004', '2026-06-08', '08:50', '17:30', 'Present',    'Biometric'),
  ('EMP005', '2026-06-08',  NULL,    NULL,   'Absent',     'Manual'),
  ('EMP006', '2026-06-08', '09:00', '17:45', 'Present',    'Manual'),
  ('EMP007', '2026-06-08',  NULL,    NULL,   'Paid Leave', 'Excel Upload'),
  ('EMP008', '2026-06-08',  NULL,    NULL,   'Absent',     'Manual'),
  ('EMP009', '2026-06-08', '09:21', '17:40', 'Late',       'Manual'),
  ('EMP010', '2026-06-08', '08:58', '17:38', 'Present',    'Biometric'),
  ('EMP011', '2026-06-08', '09:03', '17:33', 'Present',    'Biometric'),
  ('EMP012', '2026-06-08',  NULL,    NULL,   'Absent',     'Manual'),
  ('EMP013', '2026-06-08', '09:10', '13:30', 'Half Day',   'Manual'),
  ('EMP014', '2026-06-08',  NULL,    NULL,   'Paid Leave', 'Excel Upload'),
  ('EMP015', '2026-06-08', '08:48', '17:52', 'Present',    'Biometric'),
  ('EMP001', '2026-06-07', '08:52', '17:41', 'Present',    'Biometric'),
  ('EMP002', '2026-06-07', '09:05', '17:38', 'Present',    'Biometric'),
  ('EMP003', '2026-06-07', '08:59', '17:44', 'Present',    'Biometric'),
  ('EMP009', '2026-06-07', '09:00', '17:37', 'Present',    'Biometric'),
  ('EMP010', '2026-06-07', '09:00', '17:30', 'Present',    'Biometric'),
  ('EMP001', '2026-06-06', '08:50', '17:30', 'Present',    'Biometric'),
  ('EMP002', '2026-06-06', '09:40', '17:45', 'Late',       'Biometric'),
  ('EMP004', '2026-06-06',  NULL,    NULL,   'Absent',     'Manual'),
  ('EMP001', '2026-06-05', '09:00', '17:35', 'Present',    'Biometric'),
  ('EMP002', '2026-06-05', '09:01', '17:30', 'Present',    'Biometric'),
  ('EMP003', '2026-06-05',  NULL,    NULL,   'Absent',     'Manual');

-- S6. APPROVALS
INSERT INTO approvals (id, emp_id, emp_name, type, request_date, from_val, to_val, reason, status, submitted) VALUES
  ('APR001', 'EMP016', 'Neha Juvatkar',    'Leave Request',         '2026-06-10', '09-Jun', '10-Jun',         'Medical appointment - need 2 days off',              'Pending',  '2026-06-07'),
  ('APR002', 'EMP022', 'Surekha Parate',   'Attendance Correction', '2026-06-07', 'Absent', 'Present',        'Biometric machine not working that day, was present', 'Pending',  '2026-06-08'),
  ('APR003', 'EMP031', 'Swapnil Madkaikar','WFH Request',           '2026-06-11', 'Office', 'Work from Home', 'Personal family matter',                             'Pending',  '2026-06-08'),
  ('APR004', 'EMP005', 'Vikram Singh',     'Comp-Off Request',      '2026-06-14', 'Absent', 'Comp Off',       'Worked on Sunday 07-Jun',                            'Pending',  '2026-06-09'),
  ('APR005', 'EMP033', 'Danish Khan',      'Leave Request',         '2026-06-12', '',       'Casual Leave',   'Personal work',                                      'Approved', '2026-06-06');

-- S7. AUDIT LOGS
INSERT INTO audit_logs (actor, action, type, target, old_val, new_val, ip_address, logged_at) VALUES
  ('Admin',                  'Login',                           'login',    'System', '',             'Session started',   '192.168.1.10', '2026-06-09 08:30:00'),
  ('Admin',                  'Updated attendance EMP009',       'update',   'EMP009', 'Absent',       'Late',              '192.168.1.10', '2026-06-08 10:14:00'),
  ('Manager (Sneha Iyer)',   'Approved correction for EMP014',  'approval', 'EMP014', 'Unpaid Leave', 'Paid Leave',        '192.168.1.22', '2026-06-08 11:32:00'),
  ('Admin',                  'Added employee EMP056',           'create',   'EMP056', '',             'Ganesh Gole',       '192.168.1.10', '2026-06-08 09:05:00'),
  ('Admin',                  'Exported attendance CSV',         'update',   'System', '',             'Attendance export', '192.168.1.10', '2026-06-07 17:11:00'),
  ('Manager (Pradeep Vyas)', 'Approved WFH request EMP018',    'approval', 'EMP018', 'Pending',      'WFH Approved',      '192.168.1.25', '2026-06-07 12:45:00'),
  ('Admin',                  'Deleted employee EMP060',         'delete',   'EMP060', 'Ravi Kumar',   'Removed',           '192.168.1.10', '2026-06-06 14:22:00'),
  ('Admin',                  'Updated profile EMP004',          'update',   'EMP004', 'Executive',    'Manager',           '192.168.1.10', '2026-06-05 10:00:00');

-- S8. SETTINGS
INSERT INTO settings (setting_key, setting_value, updated_by) VALUES
  ('company_name',      'Coral Marine Services', 'Admin'),
  ('company_email',     'admin@coralmarine.com', 'Admin'),
  ('timezone',          'Asia/Kolkata',           'Admin'),
  ('date_format',       'DD-MMM-YYYY',            'Admin'),
  ('work_start',        '09:00',                  'Admin'),
  ('work_end',          '17:30',                  'Admin'),
  ('late_threshold',    '15',                     'Admin'),
  ('half_day_hours',    '4',                      'Admin'),
  ('notif_email',       '1',                      'Admin'),
  ('notif_slack',       '0',                      'Admin'),
  ('notif_browser',     '1',                      'Admin'),
  ('notif_absence',     '1',                      'Admin'),
  ('notif_leave',       '1',                      'Admin'),
  ('auto_backup',       '1',                      'Admin'),
  ('backup_frequency',  'Daily',                  'Admin'),
  ('two_factor',        '0',                      'Admin'),
  ('session_timeout',   '30',                     'Admin'),
  ('biometric_enabled', '1',                      'Admin'),
  ('manual_override',   '1',                      'Admin'),
  ('app_theme',         'light',                  'Admin');

-- ============================================================
-- VERIFY — uncomment and run after import
-- ============================================================
-- SELECT 'departments'  AS tbl, COUNT(*) AS rows FROM departments  UNION ALL
-- SELECT 'designations' AS tbl, COUNT(*) AS rows FROM designations UNION ALL
-- SELECT 'users'        AS tbl, COUNT(*) AS rows FROM users        UNION ALL
-- SELECT 'employees'    AS tbl, COUNT(*) AS rows FROM employees    UNION ALL
-- SELECT 'attendance'   AS tbl, COUNT(*) AS rows FROM attendance   UNION ALL
-- SELECT 'approvals'    AS tbl, COUNT(*) AS rows FROM approvals    UNION ALL
-- SELECT 'audit_logs'   AS tbl, COUNT(*) AS rows FROM audit_logs   UNION ALL
-- SELECT 'settings'     AS tbl, COUNT(*) AS rows FROM settings;
