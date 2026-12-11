import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import { createApp } from "../server.js";

async function withApp(run) {
  const directory = mkdtempSync(join(tmpdir(), "paydesk-test-"));
  const app = createApp({ dbPath: join(directory, "test.sqlite") });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    app.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function addEmployee(baseUrl, { name, email = "", payType = "salary", compensation, extra = "" }) {
  return fetch(`${baseUrl}/employees`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      full_name: name,
      email,
      pay_type: payType,
      compensation,
      ...Object.fromEntries(new URLSearchParams(extra)),
    }),
    redirect: "manual",
  });
}

test("saves employee records and rejects invalid compensation", async () => {
  await withApp(async (baseUrl) => {
    const invalid = await addEmployee(baseUrl, { name: "Riley", compensation: "-2" });
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /valid positive compensation/);

    const created = await addEmployee(baseUrl, { name: "Riley Chen", email: "riley@example.test", compensation: "62400.00" });
    assert.equal(created.status, 303);
    const listing = await fetch(`${baseUrl}/employees`);
    assert.match(await listing.text(), /Riley Chen/);
  });
});

test("calculates salary and hourly gross pay and saves a payslip", async () => {
  await withApp(async (baseUrl) => {
    await addEmployee(baseUrl, { name: "Morgan Salary", compensation: "52000" });
    await addEmployee(baseUrl, { name: "Sam Hourly", payType: "hourly", compensation: "25.50" });

    const form = new URLSearchParams({
      start_date: "2026-02-01",
      end_date: "2026-02-14",
      frequency: "biweekly",
      hours_2: "40",
    });
    const created = await fetch(`${baseUrl}/payroll`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      redirect: "manual",
    });
    assert.equal(created.status, 303);
    const runUrl = new URL(created.headers.get("location"), baseUrl);
    const run = await fetch(runUrl);
    const html = await run.text();
    assert.match(html, /\$2,000\.00/);
    assert.match(html, /\$1,020\.00/);
    const payslipLink = html.match(/href="(\/payslips\/\d+)"/)?.[1];
    assert.ok(payslipLink);
    const payslip = await fetch(`${baseUrl}${payslipLink}`);
    assert.match(await payslip.text(), /Gross pay only/);
  });
});

test("rejects duplicate payroll periods and missing hourly hours", async () => {
  await withApp(async (baseUrl) => {
    await addEmployee(baseUrl, { name: "Taylor", payType: "hourly", compensation: "20" });
    const period = {
      start_date: "2026-03-01",
      end_date: "2026-03-31",
      frequency: "monthly",
    };
    const missingHours = await fetch(`${baseUrl}/payroll`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(period),
    });
    assert.equal(missingHours.status, 400);
    assert.match(await missingHours.text(), /Enter valid hours/);

    const validRun = await fetch(`${baseUrl}/payroll`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...period, hours_1: "12.5" }),
      redirect: "manual",
    });
    assert.equal(validRun.status, 303);

    const duplicate = await fetch(`${baseUrl}/payroll`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...period, hours_1: "12.5" }),
    });
    assert.equal(duplicate.status, 400);
    assert.match(await duplicate.text(), /already exists/);
  });
});

test("keeps large hourly totals precise and protects CSV cells from formulas", async () => {
  await withApp(async (baseUrl) => {
    await addEmployee(baseUrl, { name: "=1+1", payType: "hourly", compensation: "999999999.99" });
    const created = await fetch(`${baseUrl}/payroll`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        start_date: "2026-04-01",
        end_date: "2026-04-30",
        frequency: "monthly",
        hours_1: "744",
      }),
      redirect: "manual",
    });
    assert.equal(created.status, 303);
    const csvUrl = new URL(`${created.headers.get("location")}.csv`, baseUrl);
    const csv = await fetch(csvUrl);
    const text = await csv.text();
    assert.match(text, /"'=1\+1"/);
    assert.match(text, /"743999999992\.56"/);
  });
});
