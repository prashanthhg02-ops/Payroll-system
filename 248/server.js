import { createServer as createHttpServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = join(ROOT, "data", "payroll.sqlite");
const PERIODS_PER_YEAR = {
  weekly: 52,
  biweekly: 26,
  semimonthly: 24,
  monthly: 12,
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function money(cents) {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function csvField(value) {
  const text = String(value ?? "");
  const safe = /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

function parseMoney(value) {
  const input = String(value ?? "").trim();
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(input)) return null;
  const [whole, fraction = ""] = input.split(".");
  return Number(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0")));
}

function parseHours(value) {
  const input = String(value ?? "").trim();
  if (!/^\d{1,3}(?:\.\d{1,3})?$/.test(input)) return null;
  const [whole, fraction = ""] = input.split(".");
  const milliHours = Number(BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, "0")));
  return milliHours > 0 && milliHours <= 744000 ? milliHours : null;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function formatDate(value) {
  return new Date(`${value}T00:00:00.000Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function initializeDatabase(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE,
      pay_type TEXT NOT NULL CHECK (pay_type IN ('salary', 'hourly')),
      compensation_cents INTEGER NOT NULL CHECK (compensation_cents > 0),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS payroll_runs (
      id INTEGER PRIMARY KEY,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'semimonthly', 'monthly')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (start_date, end_date)
    );
    CREATE TABLE IF NOT EXISTS payroll_items (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
      employee_name TEXT NOT NULL,
      pay_type TEXT NOT NULL CHECK (pay_type IN ('salary', 'hourly')),
      compensation_cents INTEGER NOT NULL,
      hours_milli INTEGER,
      gross_cents INTEGER NOT NULL CHECK (gross_cents >= 0),
      UNIQUE (run_id, employee_id)
    );
  `);
  return db;
}

function layout(title, content, active, notice = "") {
  const nav = [
    ["Dashboard", "/", "home"],
    ["Employees", "/employees", "employees"],
    ["Run payroll", "/payroll/new", "payroll"],
  ].map(([label, href, key]) =>
    `<a class="${active === key ? "active" : ""}" href="${href}">${label}</a>`,
  ).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} · PayDesk</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <header class="topbar">
    <a class="brand" href="/">PayDesk<span>PAYROLL</span></a>
    <nav aria-label="Main navigation">${nav}</nav>
  </header>
  <main class="page">
    ${notice ? `<div class="notice" role="status">${escapeHtml(notice)}</div>` : ""}
    ${content}
  </main>
  <footer>PayDesk · Local payroll records · Gross pay only</footer>
</body>
</html>`;
}

function page(title, content, active, notice = "", status = 200) {
  return {
    status,
    body: layout(title, content, active, notice),
    headers: { "content-type": "text/html; charset=utf-8" },
  };
}

function redirect(location) {
  return { status: 303, body: "", headers: { location } };
}

function send(response, result) {
  response.writeHead(result.status, result.headers);
  response.end(result.body);
}

async function readForm(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 20000) throw new Error("Form submission is too large");
  }
  return new URLSearchParams(body);
}

function employeeForm(employee = {}, error = "") {
  const payType = employee.pay_type === "hourly" ? "hourly" : "salary";
  const compensation = employee.compensation_cents
    ? (employee.compensation_cents / 100).toFixed(2)
    : "";
  const content = `<div class="page-heading">
    <div><p class="eyebrow">EMPLOYEE RECORD</p><h1>${employee.id ? "Edit employee" : "Add employee"}</h1></div>
    <a class="button button-quiet" href="/employees">Back to employees</a>
  </div>
  ${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ""}
  <form class="card form-card" method="post" action="${employee.id ? `/employees/${employee.id}/edit` : "/employees"}">
    <label>Full name<input name="full_name" required maxlength="120" value="${escapeHtml(employee.full_name)}"></label>
    <label>Email address <span class="muted">(optional)</span><input type="email" name="email" maxlength="254" value="${escapeHtml(employee.email)}"></label>
    <label>Pay type
      <select name="pay_type">
        <option value="salary" ${payType === "salary" ? "selected" : ""}>Annual salary</option>
        <option value="hourly" ${payType === "hourly" ? "selected" : ""}>Hourly rate</option>
      </select>
    </label>
    <label>Compensation amount (USD)
      <input name="compensation" inputmode="decimal" placeholder="0.00" required value="${escapeHtml(compensation)}">
      <span class="muted">Based on the selected pay type: annual salary or hourly rate.</span>
    </label>
    <div class="form-actions"><button class="button" type="submit">Save employee</button></div>
  </form>`;
  return page(employee.id ? "Edit employee" : "Add employee", content, "employees");
}

function employeeTable(employees) {
  if (!employees.length) {
    return `<div class="empty-state"><h2>No employees yet</h2><p>Add your first employee to start setting up payroll.</p><a class="button" href="/employees/new">Add employee</a></div>`;
  }
  const rows = employees.map((employee) => `<tr>
    <td><strong>${escapeHtml(employee.full_name)}</strong><small>${escapeHtml(employee.email || "No email")}</small></td>
    <td><span class="pill">${employee.pay_type === "salary" ? "Salary" : "Hourly"}</span></td>
    <td>${money(employee.compensation_cents)}${employee.pay_type === "salary" ? " / year" : " / hour"}</td>
    <td><span class="status ${employee.active ? "status-active" : "status-inactive"}">${employee.active ? "Active" : "Inactive"}</span></td>
    <td class="actions">
      <a class="text-link" href="/employees/${employee.id}/edit">Edit</a>
      <form method="post" action="/employees/${employee.id}/toggle">
        <button class="text-button" type="submit">${employee.active ? "Deactivate" : "Activate"}</button>
      </form>
    </td>
  </tr>`).join("");
  return `<div class="table-wrap"><table>
    <thead><tr><th>Employee</th><th>Pay type</th><th>Compensation</th><th>Status</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function payrollForm(employees, error = "", values = {}) {
  const hoursRows = employees.filter((employee) => employee.pay_type === "hourly").map((employee) =>
    `<label class="hours-row"><span><strong>${escapeHtml(employee.full_name)}</strong><small>Hourly employee</small></span>
      <input type="number" name="hours_${employee.id}" min="0.001" max="744" step="0.001" inputmode="decimal" placeholder="Hours" value="${escapeHtml(values[`hours_${employee.id}`])}">
    </label>`,
  ).join("");
  const content = `<div class="page-heading">
    <div><p class="eyebrow">PAY PERIOD</p><h1>Create payroll run</h1></div>
    <a class="button button-quiet" href="/">Cancel</a>
  </div>
  <p class="lead">Review the period and enter hours for hourly employees. Salary pay is calculated from annual salary and the selected frequency.</p>
  ${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ""}
  ${employees.length ? `<form class="card form-card" method="post" action="/payroll">
    <div class="form-grid">
      <label>Period start<input type="date" name="start_date" required value="${escapeHtml(values.start_date)}"></label>
      <label>Period end<input type="date" name="end_date" required value="${escapeHtml(values.end_date)}"></label>
    </div>
    <label>Pay frequency
      <select name="frequency" required>
        <option value="weekly" ${values.frequency === "weekly" ? "selected" : ""}>Weekly · 52 periods/year</option>
        <option value="biweekly" ${values.frequency === "biweekly" ? "selected" : ""}>Biweekly · 26 periods/year</option>
        <option value="semimonthly" ${values.frequency === "semimonthly" ? "selected" : ""}>Semimonthly · 24 periods/year</option>
        <option value="monthly" ${!values.frequency || values.frequency === "monthly" ? "selected" : ""}>Monthly · 12 periods/year</option>
      </select>
    </label>
    ${hoursRows ? `<div class="hours-section"><h2>Hourly employee hours</h2><p class="muted">Enter hours worked in this period. Hours must be greater than zero and at most 744.</p>${hoursRows}</div>` : ""}
    <div class="callout">This run calculates gross pay only. Taxes, benefits, overtime, and other deductions are not included.</div>
    <div class="form-actions"><button class="button" type="submit">Calculate and save payroll</button></div>
  </form>` : `<div class="empty-state"><h2>No active employees</h2><p>Add or activate an employee before creating a payroll run.</p><a class="button" href="/employees/new">Add employee</a></div>`}`;
  return page("Create payroll", content, "payroll");
}

export function createApp({ dbPath = process.env.PAYROLL_DB_PATH || DEFAULT_DB_PATH } = {}) {
  const db = initializeDatabase(dbPath);

  const handler = async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname;
    const notice = url.searchParams.get("notice") || "";
    let result;

    try {
      if (request.method === "GET" && path === "/style.css") {
        response.writeHead(200, { "content-type": "text/css; charset=utf-8" });
        response.end(readFileSync(join(ROOT, "public", "style.css")));
        return;
      }

      if (request.method === "GET" && path === "/") {
        const employeeCount = db.prepare("SELECT COUNT(*) AS count FROM employees WHERE active = 1").get().count;
        const latestRuns = db.prepare(`
          SELECT r.id, r.start_date, r.end_date, r.frequency, COUNT(i.id) AS employee_count,
            COALESCE(SUM(i.gross_cents), 0) AS total_gross
          FROM payroll_runs r LEFT JOIN payroll_items i ON i.run_id = r.id
          GROUP BY r.id ORDER BY r.id DESC LIMIT 5
        `).all();
        const runRows = latestRuns.length ? latestRuns.map((run) => `<tr>
          <td><a class="text-link" href="/payroll/${run.id}">#${run.id}</a></td>
          <td>${formatDate(run.start_date)} – ${formatDate(run.end_date)}</td>
          <td>${run.employee_count}</td><td><strong>${money(run.total_gross)}</strong></td>
          <td><a class="text-link" href="/payroll/${run.id}">View run</a></td>
        </tr>`).join("") : `<tr><td class="table-empty" colspan="5">No payroll runs yet. Start by creating your first payroll run.</td></tr>`;
        result = page("Dashboard", `<div class="page-heading">
          <div><p class="eyebrow">PAYROLL OVERVIEW</p><h1>Dashboard</h1></div>
          <a class="button" href="/payroll/new">Create payroll run</a>
        </div>
        <section class="summary-grid">
          <div class="summary-card"><span>Active employees</span><strong>${employeeCount}</strong><a href="/employees">Manage employees →</a></div>
          <div class="summary-card summary-accent"><span>Payroll runs</span><strong>${db.prepare("SELECT COUNT(*) AS count FROM payroll_runs").get().count}</strong><span class="muted">Saved to your local database</span></div>
        </section>
        <section class="section">
          <div class="section-heading"><div><p class="eyebrow">HISTORY</p><h2>Recent payroll runs</h2></div><a class="text-link" href="/payroll/new">New run →</a></div>
          <div class="table-wrap"><table><thead><tr><th>Run</th><th>Pay period</th><th>Employees</th><th>Total gross</th><th></th></tr></thead><tbody>${runRows}</tbody></table></div>
        </section>
        <p class="footnote">Gross pay only · No taxes, statutory deductions, benefits, or overtime calculations.</p>`, "home", notice);
      } else if (request.method === "GET" && path === "/employees") {
        const employees = db.prepare("SELECT * FROM employees ORDER BY active DESC, full_name COLLATE NOCASE").all();
        result = page("Employees", `<div class="page-heading">
          <div><p class="eyebrow">PEOPLE</p><h1>Employees</h1></div>
          <a class="button" href="/employees/new">Add employee</a>
        </div>${employeeTable(employees)}`, "employees", notice);
      } else if (request.method === "GET" && path === "/employees/new") {
        result = employeeForm();
      } else if (request.method === "POST" && path === "/employees") {
        const form = await readForm(request);
        const fullName = (form.get("full_name") || "").trim();
        const email = (form.get("email") || "").trim().toLowerCase() || null;
        const payType = form.get("pay_type");
        const compensationCents = parseMoney(form.get("compensation"));
        const employee = { full_name: fullName, email, pay_type: payType, compensation_cents: compensationCents };
        if (!fullName || fullName.length > 120 || (email && email.length > 254)
          || !["salary", "hourly"].includes(payType) || compensationCents === null || compensationCents <= 0) {
          result = employeeForm(employee, "Enter a name and a valid positive compensation amount (up to two decimal places).");
          result.status = 400;
        } else {
          try {
            db.prepare("INSERT INTO employees (full_name, email, pay_type, compensation_cents) VALUES (?, ?, ?, ?)")
              .run(fullName, email, payType, compensationCents);
            result = redirect("/employees?notice=Employee%20saved");
          } catch (error) {
            if (error.code !== "SQLITE_CONSTRAINT_UNIQUE") throw error;
            result = employeeForm(employee, "An employee with that email address already exists.");
            result.status = 400;
          }
        }
      } else if (request.method === "GET" && /^\/employees\/\d+\/edit$/.test(path)) {
        const id = Number(path.split("/")[2]);
        const employee = db.prepare("SELECT * FROM employees WHERE id = ?").get(id);
        result = employee
          ? employeeForm(employee)
          : page("Not found", "<div class=\"empty-state\"><h2>Employee not found</h2><a class=\"button\" href=\"/employees\">Back to employees</a></div>", "employees", "", 404);
      } else if (request.method === "POST" && /^\/employees\/\d+\/edit$/.test(path)) {
        const id = Number(path.split("/")[2]);
        const existing = db.prepare("SELECT * FROM employees WHERE id = ?").get(id);
        if (!existing) {
          result = page("Not found", "<div class=\"empty-state\"><h2>Employee not found</h2><a class=\"button\" href=\"/employees\">Back to employees</a></div>", "employees", "", 404);
        } else {
          const form = await readForm(request);
          const fullName = (form.get("full_name") || "").trim();
          const email = (form.get("email") || "").trim().toLowerCase() || null;
          const payType = form.get("pay_type");
          const compensationCents = parseMoney(form.get("compensation"));
          const employee = { ...existing, full_name: fullName, email, pay_type: payType, compensation_cents: compensationCents };
          if (!fullName || fullName.length > 120 || (email && email.length > 254)
            || !["salary", "hourly"].includes(payType) || compensationCents === null || compensationCents <= 0) {
            result = employeeForm(employee, "Enter a name and a valid positive compensation amount (up to two decimal places).");
            result.status = 400;
          } else {
            try {
              db.prepare("UPDATE employees SET full_name = ?, email = ?, pay_type = ?, compensation_cents = ? WHERE id = ?")
                .run(fullName, email, payType, compensationCents, id);
              result = redirect("/employees?notice=Employee%20updated");
            } catch (error) {
              if (error.code !== "SQLITE_CONSTRAINT_UNIQUE") throw error;
              result = employeeForm(employee, "An employee with that email address already exists.");
              result.status = 400;
            }
          }
        }
      } else if (request.method === "POST" && /^\/employees\/\d+\/toggle$/.test(path)) {
        const id = Number(path.split("/")[2]);
        const employee = db.prepare("SELECT id, active FROM employees WHERE id = ?").get(id);
        if (!employee) {
          result = page("Not found", "<div class=\"empty-state\"><h2>Employee not found</h2><a class=\"button\" href=\"/employees\">Back to employees</a></div>", "employees", "", 404);
        } else {
          db.prepare("UPDATE employees SET active = ? WHERE id = ?").run(employee.active ? 0 : 1, id);
          result = redirect("/employees?notice=Employee%20status%20updated");
        }
      } else if (request.method === "GET" && path === "/payroll/new") {
        const employees = db.prepare("SELECT * FROM employees WHERE active = 1 ORDER BY full_name COLLATE NOCASE").all();
        result = payrollForm(employees);
      } else if (request.method === "POST" && path === "/payroll") {
        const form = await readForm(request);
        const values = Object.fromEntries(form);
        const employees = db.prepare("SELECT * FROM employees WHERE active = 1 ORDER BY full_name COLLATE NOCASE").all();
        const { start_date: startDate, end_date: endDate, frequency } = values;
        let error = "";
        if (!employees.length) error = "Add or activate at least one employee before running payroll.";
        else if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) error = "Enter a valid period with an end date on or after the start date.";
        else if (!Object.hasOwn(PERIODS_PER_YEAR, frequency)) error = "Select a valid pay frequency.";
        else if (db.prepare("SELECT id FROM payroll_runs WHERE start_date = ? AND end_date = ?").get(startDate, endDate)) {
          error = "A payroll run already exists for that period.";
        }

        const calculations = [];
        if (!error) {
          for (const employee of employees) {
            if (employee.pay_type === "salary") {
              const periods = PERIODS_PER_YEAR[frequency];
              calculations.push({ employee, hoursMilli: null, grossCents: Math.floor((employee.compensation_cents + periods / 2) / periods) });
            } else {
              const hoursMilli = parseHours(values[`hours_${employee.id}`]);
              if (hoursMilli === null) {
                error = `Enter valid hours (greater than zero, up to 744) for ${employee.full_name}.`;
                break;
              }
              const grossCents = Number(
                (BigInt(employee.compensation_cents) * BigInt(hoursMilli) + 500n) / 1000n,
              );
              calculations.push({
                employee,
                hoursMilli,
                grossCents,
              });
            }
          }
        }

        if (error) {
          result = payrollForm(employees, error, values);
          result.status = 400;
        } else {
          db.exec("BEGIN");
          try {
            const run = db.prepare("INSERT INTO payroll_runs (start_date, end_date, frequency) VALUES (?, ?, ?)")
              .run(startDate, endDate, frequency);
            const insertItem = db.prepare(`
              INSERT INTO payroll_items (run_id, employee_id, employee_name, pay_type, compensation_cents, hours_milli, gross_cents)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `);
            for (const item of calculations) {
              insertItem.run(
                run.lastInsertRowid,
                item.employee.id,
                item.employee.full_name,
                item.employee.pay_type,
                item.employee.compensation_cents,
                item.hoursMilli,
                item.grossCents,
              );
            }
            db.exec("COMMIT");
            result = redirect(`/payroll/${run.lastInsertRowid}`);
          } catch (error) {
            db.exec("ROLLBACK");
            if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
              result = payrollForm(employees, "A payroll run already exists for that period.", values);
              result.status = 400;
            } else {
              throw error;
            }
          }
        }
      } else if (request.method === "GET" && /^\/payroll\/\d+\.csv$/.test(path)) {
        const runId = Number(path.match(/\d+/)[0]);
        const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(runId);
        if (!run) {
          result = page("Not found", "<div class=\"empty-state\"><h2>Payroll run not found</h2><a class=\"button\" href=\"/\">Back to dashboard</a></div>", "home", "", 404);
        } else {
          const items = db.prepare("SELECT * FROM payroll_items WHERE run_id = ? ORDER BY employee_name COLLATE NOCASE").all(runId);
          const lines = [
            ["Employee", "Pay type", "Compensation", "Hours", "Gross pay"],
            ...items.map((item) => [
              item.employee_name,
              item.pay_type,
              (item.compensation_cents / 100).toFixed(2),
              item.hours_milli === null ? "" : (item.hours_milli / 1000).toFixed(3),
              (item.gross_cents / 100).toFixed(2),
            ]),
          ];
          const csv = lines.map((row) => row.map(csvField).join(",")).join("\r\n");
          response.writeHead(200, {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="payroll-${runId}.csv"`,
          });
          response.end(csv);
          return;
        }
      } else if (request.method === "GET" && /^\/payroll\/\d+$/.test(path)) {
        const runId = Number(path.split("/")[2]);
        const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(runId);
        if (!run) {
          result = page("Not found", "<div class=\"empty-state\"><h2>Payroll run not found</h2><a class=\"button\" href=\"/\">Back to dashboard</a></div>", "home", "", 404);
        } else {
          const items = db.prepare("SELECT * FROM payroll_items WHERE run_id = ? ORDER BY employee_name COLLATE NOCASE").all(runId);
          const total = items.reduce((sum, item) => sum + item.gross_cents, 0);
          const rows = items.map((item) => `<tr>
            <td><strong>${escapeHtml(item.employee_name)}</strong></td>
            <td><span class="pill">${item.pay_type === "salary" ? "Salary" : "Hourly"}</span></td>
            <td>${item.hours_milli === null ? "—" : (item.hours_milli / 1000).toFixed(3)}</td>
            <td>${money(item.compensation_cents)}${item.pay_type === "salary" ? " / year" : " / hour"}</td>
            <td><strong>${money(item.gross_cents)}</strong></td>
            <td><a class="text-link" href="/payslips/${item.id}">Payslip</a></td>
          </tr>`).join("");
          result = page(`Payroll run #${runId}`, `<div class="page-heading">
            <div><p class="eyebrow">PAYROLL RUN #${runId}</p><h1>${formatDate(run.start_date)} – ${formatDate(run.end_date)}</h1></div>
            <div class="heading-actions"><a class="button button-quiet" href="/">Dashboard</a><a class="button" href="/payroll/${runId}.csv">Download CSV</a></div>
          </div>
          <section class="summary-grid"><div class="summary-card"><span>Pay frequency</span><strong class="capitalize">${run.frequency}</strong><span class="muted">${PERIODS_PER_YEAR[run.frequency]} periods per year</span></div>
            <div class="summary-card summary-accent"><span>Total gross pay</span><strong>${money(total)}</strong><span class="muted">${items.length} employees · gross pay only</span></div></section>
          <section class="section"><div class="section-heading"><div><p class="eyebrow">PAYROLL DETAILS</p><h2>Employee pays</h2></div></div>
            <div class="table-wrap"><table><thead><tr><th>Employee</th><th>Pay type</th><th>Hours</th><th>Rate / salary</th><th>Gross pay</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
          </section><p class="footnote">This saved run is a gross-pay record. No taxes, statutory deductions, benefits, or overtime calculations are included.</p>`, "payroll", notice);
        }
      } else if (request.method === "GET" && /^\/payslips\/\d+$/.test(path)) {
        const itemId = Number(path.split("/")[2]);
        const item = db.prepare(`
          SELECT i.*, r.start_date, r.end_date, r.frequency
          FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.id = ?
        `).get(itemId);
        if (!item) {
          result = page("Not found", "<div class=\"empty-state\"><h2>Payslip not found</h2><a class=\"button\" href=\"/\">Back to dashboard</a></div>", "home", "", 404);
        } else {
          const payBasis = item.pay_type === "salary"
            ? `Annual salary · ${money(item.compensation_cents)}`
            : `Hourly rate · ${money(item.compensation_cents)} × ${(item.hours_milli / 1000).toFixed(3)} hours`;
          result = page(`Payslip · ${item.employee_name}`, `<div class="page-heading no-print">
            <div><p class="eyebrow">PAYSLIP · RUN #${item.run_id}</p><h1>${escapeHtml(item.employee_name)}</h1></div>
            <div class="heading-actions"><a class="button button-quiet" href="/payroll/${item.run_id}">Back to run</a><button class="button" onclick="window.print()">Print payslip</button></div>
          </div>
          <article class="payslip card"><div class="payslip-header"><div><p class="eyebrow">PAY PERIOD</p><h2>${formatDate(item.start_date)} – ${formatDate(item.end_date)}</h2></div><span class="pill">${item.frequency}</span></div>
            <div class="payslip-line"><span>Pay basis</span><strong>${escapeHtml(payBasis)}</strong></div>
            ${item.hours_milli === null ? "" : `<div class="payslip-line"><span>Hours worked</span><strong>${(item.hours_milli / 1000).toFixed(3)}</strong></div>`}
            <div class="payslip-total"><span>Gross pay</span><strong>${money(item.gross_cents)}</strong></div>
            <p class="footnote">Gross pay only. No taxes, statutory deductions, benefits, or overtime calculations are included.</p>
          </article>`, "payroll");
        }
      } else {
        result = page("Not found", `<div class="empty-state"><h2>Page not found</h2><p>The page you requested doesn't exist.</p><a class="button" href="/">Go to dashboard</a></div>`, "", "", 404);
      }
      send(response, result);
    } catch (error) {
      console.error("Request failed:", error);
      if (!response.headersSent) {
        send(response, page("Server error", `<div class="empty-state"><h2>Something went wrong</h2><p>The request could not be completed. Check the server log for details.</p><a class="button" href="/">Go to dashboard</a></div>`, "", "", 500));
      } else {
        response.end();
      }
    }
  };

  handler.close = () => db.close();
  return handler;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  const app = createApp();
  const server = createHttpServer(app);
  server.listen(port, host, () => {
    console.log(`PayDesk is running at http://${host}:${port}`);
    console.log(`SQLite database: ${process.env.PAYROLL_DB_PATH || DEFAULT_DB_PATH}`);
  });
  const shutdown = () => server.close(() => {
    app.close();
    process.exit(0);
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
