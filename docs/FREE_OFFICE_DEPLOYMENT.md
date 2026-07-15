# Free Office/LAN Deployment Guide

## Recommended setup
- Use one office PC as the server.
- Install Node.js LTS.
- Keep this project folder on that PC.
- Users open the system from LAN using the server PC IP, for example:
  `http://192.168.1.10:3000`

## First-time setup
1. Copy `.env.example` to `.env`.
2. Change `ADMIN_PASSWORD`.
3. Set `BACKUP_DIR` to a safe folder, preferably OneDrive/Google Drive synced folder.
4. Run `scripts/install-dependencies.bat`.
5. Run `scripts/start-server.bat`.

## Daily backup
The server automatically creates one backup per day in `BACKUP_DIR`.
Default backup folder: `./backups`.

Recommended free backup path:
`D:\CoralBackup`

For safer backup, sync that folder with OneDrive/Google Drive.

## Two offices free access
Use Tailscale or ZeroTier free plan between both offices.
Then office 2 can open the same server IP securely.

## Important
- Do not share the real `.env` file.
- Do not delete `coral_marine.db` unless you have a backup.
- Keep at least 30 daily backup files.
