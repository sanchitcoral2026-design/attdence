REAL EMAIL UPDATE

Changes made:
1. Removed the frontend Demo Email Preview popup.
2. Approve/Reject now calls backend API routes.
3. Backend sends Gmail email through nodemailer.
4. If email fails, leave approval/rejection still remains saved.
5. UI shows either "Email sent" or "Email notification failed".
6. SMTP_PASS spaces are automatically removed by server.js.

Before testing real email:
- Create .env in the same folder as server.js and package.json.
- Use .env.example as the template.
- Restart the server after changing .env.
