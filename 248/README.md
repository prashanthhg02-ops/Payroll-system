# PayDesk

A lightweight local payroll app using Node.js and SQLite. It stores employee compensation and gross-pay payroll runs in a local database, with printable payslips and CSV exports.

## Requirements

- Node.js 22.5 or later (uses the built-in `node:sqlite` module)

## Run locally

```powershell
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The app creates `data\payroll.sqlite` the first time it starts.

To select another database file, set `PAYROLL_DB_PATH` before starting:

```powershell
$env:PAYROLL_DB_PATH = "C:\path\to\payroll.sqlite"
npm start
```

To change the port, set `PORT` (default: `3000`). The app listens only on `127.0.0.1` by default.

## Included

- Employee records with annual salary or hourly compensation
- Employee activation and deactivation
- Payroll runs with weekly, biweekly, semimonthly, or monthly salary calculations
- Hourly gross-pay calculations based on hours entered for each run
- Saved payroll history, printable individual payslips, and CSV downloads
- SQLite constraints and transactions for payroll records

## Payroll scope

This starter app calculates and records **gross pay only**. It does not calculate tax, statutory deductions, benefits, overtime, or net pay, and it is not configured for any country's payroll compliance. Salary amounts are annualized over the selected number of pay periods. Hourly runs accept up to 744 hours per employee per pay period; overtime rules are not applied.

The app has no user accounts or access controls. Keep it on a trusted local machine and do not expose it to a public network or use it to process real payroll without adding appropriate security, backups, audit controls, and jurisdiction-specific payroll rules.

## Tests

```powershell
npm test
```
