#!/usr/bin/env node
/**
 * Reproducible browser E2E for the features under review.
 *
 * Preconditions (normally provided by scripts/testing/run-e2e.sh):
 *   - docker-compose.e2e.yml is up on E2E_BASE_URL (default http://localhost:3100)
 *   - an admin named E2E_ADMIN_USERNAME exists with E2E_ADMIN_TEMP_PASSWORD
 *     (mustChangePassword=true, or already changed to E2E_ADMIN_PASSWORD)
 *   - the synthetic page.test site is reachable through the test Squid config
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, request } from "playwright";

const BASE_URL = (process.env.E2E_BASE_URL ?? "http://localhost:3100").replace(/\/+$/, "");
const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? "e2e_admin";
const ADMIN_TEMP_PASSWORD = process.env.E2E_ADMIN_TEMP_PASSWORD ?? "E2eAdminTemp1!";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "E2eAdminFinal1!";
const EMPLOYEE_TEMP_PASSWORD = process.env.E2E_EMPLOYEE_TEMP_PASSWORD ?? "E2eWorkerTemp1!";
const EMPLOYEE_PASSWORD = process.env.E2E_EMPLOYEE_PASSWORD ?? "E2eWorkerFinal1!";
const TEST_PAGE = process.env.E2E_TEST_PAGE_URL ?? "http://page.test/";
const LONG_COMPUTE_MS = Number(process.env.E2E_LONG_COMPUTE_MS ?? 12_000);

function csrfHeaders(csrf) {
  return { "x-csrf-token": csrf, origin: BASE_URL };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function expectOk(response, label) {
  if (!response.ok()) {
    const body = await response.text().catch(() => "");
    throw new Error(`${label}: HTTP ${response.status()} ${body.slice(0, 500)}`);
  }
  return response;
}

async function loginAndPreparePassword(api, username, tempPassword, finalPassword) {
  let response = await api.post("/api/auth/login", {
    data: { username, password: tempPassword },
  });
  let usedPassword = tempPassword;
  let changed = false;
  if (!response.ok()) {
    response = await api.post("/api/auth/login", {
      data: { username, password: finalPassword },
    });
    usedPassword = finalPassword;
  }
  await expectOk(response, `login ${username}`);
  const body = await response.json();
  if (body.user.mustChangePassword) {
    await expectOk(
      await api.post("/api/auth/change-password", {
        headers: csrfHeaders(body.csrfToken),
        data: { currentPassword: usedPassword, newPassword: finalPassword },
      }),
      `change password ${username}`,
    );
    changed = true;
  }
  return { csrf: body.csrfToken, changed };
}

async function waitForOnline(page, timeout = 90_000) {
  await page.waitForFunction(
    () => document.querySelector(".conn-text")?.textContent?.trim() === "Онлайн",
    null,
    { timeout },
  );
  if (process.env.E2E_EXPECT_WEBRTC === "1") {
    await page.waitForFunction(() => {
      const video = document.querySelector("video.browser-video");
      return document.querySelector(".browser-screen[data-transport=webrtc][data-state=playing]") &&
        video?.videoWidth > 0 && video.currentTime > 0 && video.srcObject?.active;
    }, null, { timeout: 30_000 });
  }
}

async function waitForTabTitle(page, title, timeout = 30_000) {
  await page.waitForFunction(
    (expected) =>
      Array.from(document.querySelectorAll(".tab-title")).some((element) =>
        element.textContent?.includes(expected),
      ),
    title,
    { timeout },
  );
}

async function navigateRemote(page, url) {
  const input = page.locator('input[aria-label="Адрес сайта"]');
  await input.waitFor({ state: "visible", timeout: 60_000 });
  await input.click();
  await input.fill(url);
  // Let React commit the controlled input before submitting the form.
  await page.waitForTimeout(150);
  await input.press("Enter");
}

async function newRemoteTab(page) {
  await page.getByRole("button", { name: "Новая вкладка", exact: true }).click();
}

async function waitForEmployeeConnection(adminApi, userId, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const response = await adminApi.get("/api/admin/connections");
    if (response.ok()) {
      const body = await response.json();
      const match = body.connections.find((connection) => connection.userId === userId);
      if (match) return match;
    }
    await sleep(500);
  }
  throw new Error("Employee browser connection did not appear");
}

async function waitForNewEmployeeConnection(adminApi, userId, previousId, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const response = await adminApi.get("/api/admin/connections");
    if (response.ok()) {
      const body = await response.json();
      const match = body.connections.find(
        (connection) => connection.userId === userId && connection.id !== previousId,
      );
      if (match) return match;
    }
    await sleep(500);
  }
  throw new Error("Employee browser did not reconnect after the admin restart");
}

// A Playwright emulation, not an operating-system keyboard test.
async function mobileInput(browser, employeeApi) {
  const context = await browser.newContext({
    viewport: {width:390,height:844}, isMobile:true, hasTouch:true, deviceScaleFactor:2,
  });
  await context.addCookies((await employeeApi.storageState()).cookies);
  const page = await context.newPage();
  await page.goto(BASE_URL + "/workspace");
  await waitForOnline(page);
  await navigateRemote(page, TEST_PAGE + "mobile.html");
  await waitForTabTitle(page, "touch-ready");
  const area = page.locator(".browser-screen");
  await area.tap();
  await page.locator(".keyboard-toggle").waitFor({state:"visible"});
  await area.tap();
  await page.waitForFunction(() => document.activeElement?.classList.contains("key-capture"));
  await page.keyboard.insertText("Привет");
  await waitForTabTitle(page, "touch-step-1");
  const cdp = await context.newCDPSession(page);
  await cdp.send("Input.imeSetComposition",{text:" ми",selectionStart:3,selectionEnd:3});
  await cdp.send("Input.imeSetComposition",{text:" мир",selectionStart:4,selectionEnd:4});
  await cdp.send("Input.insertText",{text:" мир"});
  await waitForTabTitle(page, "touch-step-2");
  await page.locator('[aria-label="Текст и буфер"]').click();
  await page.getByPlaceholder("Вставьте или наберите текст…").fill("!");
  await page.getByRole("button",{name:"Вставить в страницу",exact:true}).click();
  await waitForTabTitle(page, "touch-step-3");
  await page.keyboard.press("Escape");
  await page.setViewportSize({width:844,height:390});
  await page.waitForFunction(() => {
    const video=document.querySelector("video.browser-video");
    return video.videoWidth > video.videoHeight && video.videoHeight > 0;
  });
  await page.evaluate(() => {
    Object.defineProperty(document,"hidden",{configurable:true,value:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitForOnline(page);
  await waitForTabTitle(page,"touch-step-3");
  await context.close();
  console.log("[e2e] touch proxy, Cyrillic, IME, paste, rotation and simulated visibility return OK");
}

async function main() {
  const adminApi = await request.newContext({ baseURL: BASE_URL });
  const employeeApi = await request.newContext({ baseURL: BASE_URL });
  const browser = await chromium.launch({ headless: true, channel: process.env.E2E_BROWSER_CHANNEL });
  let adminPage;
  let employeePage;
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const employeeUsername = `e2e_worker_${suffix}`;
  const sharedFileName = `e2e-shared-${suffix}.txt`;
  try {
    console.log(`[e2e] base URL: ${BASE_URL}`);
    const adminSession = await loginAndPreparePassword(
      adminApi,
      ADMIN_USERNAME,
      ADMIN_TEMP_PASSWORD,
      ADMIN_PASSWORD,
    );
    console.log(`[e2e] admin logged in${adminSession.changed ? " and changed password" : ""}`);

    const createEmployee = await expectOk(
      await adminApi.post("/api/admin/users", {
        headers: csrfHeaders(adminSession.csrf),
        data: {
          username: employeeUsername,
          displayName: "E2E Worker",
          role: "employee",
          password: EMPLOYEE_TEMP_PASSWORD,
        },
      }),
      "create employee",
    );
    const employee = (await createEmployee.json()).user;
    await loginAndPreparePassword(
      employeeApi,
      employeeUsername,
      EMPLOYEE_TEMP_PASSWORD,
      EMPLOYEE_PASSWORD,
    );
    console.log(`[e2e] employee ${employeeUsername} prepared`);

    const prepared = await expectOk(
      await adminApi.post(`/api/admin/users/${employee.id}/prepare-workspace`, {
        headers: csrfHeaders(adminSession.csrf),
      }),
      "prepare workspace",
    );
    const prep = await prepared.json();
    assert.ok(prep.prepareUrl);
    console.log(`[e2e] preparing ${prep.slotId}`);

    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await adminContext.addCookies((await adminApi.storageState()).cookies);
    adminPage = await adminContext.newPage();
    await adminPage.goto(`${BASE_URL}${prep.prepareUrl}`, { waitUntil: "domcontentloaded" });
    await waitForOnline(adminPage);
    await navigateRemote(adminPage, `${TEST_PAGE}?ms=0&label=first&title=prep-tab-one`);
    await newRemoteTab(adminPage);
    await navigateRemote(adminPage, `${TEST_PAGE}?ms=0&label=second&title=prep-tab-two`);
    await waitForTabTitle(adminPage, "prep-tab-one");
    await waitForTabTitle(adminPage, "prep-tab-two");
    await adminPage.getByRole("button", { name: "Завершить и передать", exact: true }).click();
    await adminPage.waitForURL("**/admin/users", { timeout: 60_000 });
    adminPage = null;
    await adminContext.close();
    console.log("[e2e] preparation finished and handed over");

    const employeeContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    employeePage = await employeeContext.newPage();
    await employeePage.goto(`${BASE_URL}/login`, { waitUntil: "domcontentloaded" });
    await employeePage.locator('input[name="username"]').fill(employeeUsername);
    await employeePage.locator('input[name="password"]').fill(EMPLOYEE_PASSWORD);
    await employeePage.locator('button[type="submit"]').click();
    await employeePage.waitForURL("**/workspace", { timeout: 60_000 });
    await waitForOnline(employeePage);
    await waitForTabTitle(employeePage, "prep-tab-one");
    await waitForTabTitle(employeePage, "prep-tab-two");
    console.log("[e2e] employee inherited the prepared profile and tabs");

    await newRemoteTab(employeePage);
    await navigateRemote(employeePage, `${TEST_PAGE}?ms=${LONG_COMPUTE_MS}&label=long&title=long-compute-done`);
    await employeePage.waitForTimeout(2_000);
    const deadline = Date.now() + LONG_COMPUTE_MS + 5_000;
    while (Date.now() < deadline) {
      const status = await employeePage.locator(".conn-text").innerText();
      assert.equal(status.trim(), "Онлайн", "the connected user was disconnected during long computation");
      await employeePage.waitForTimeout(1_000);
    }
    await waitForTabTitle(employeePage, "long-compute-done", LONG_COMPUTE_MS + 30_000);
    console.log("[e2e] long-running page computation kept the browser connected");

    const beforeConnection = await waitForEmployeeConnection(adminApi, employee.id);
    await expectOk(
      await adminApi.post(`/api/admin/users/${employee.id}/restart-workspace`, {
        headers: csrfHeaders(adminSession.csrf),
      }),
      "restart workspace",
    );
    const afterConnection = await waitForNewEmployeeConnection(
      adminApi,
      employee.id,
      beforeConnection.id,
    );
    assert.notEqual(afterConnection.id, beforeConnection.id);
    await waitForOnline(employeePage);
    await waitForTabTitle(employeePage, "prep-tab-one");
    await waitForTabTitle(employeePage, "prep-tab-two");
    await waitForTabTitle(employeePage, "long-compute-done", LONG_COMPUTE_MS + 30_000);
    console.log("[e2e] browser reconnect after admin restart restored all tabs");

    await employeePage.getByRole("button", { name: "Файлы", exact: true }).click();
    await employeePage.getByRole("tab", { name: "Общая папка", exact: true }).click();
    await employeePage.locator('input[type="file"]').setInputFiles({
      name: sharedFileName,
      mimeType: "text/plain",
      buffer: Buffer.from("shared E2E content", "utf8"),
    });
    await employeePage.locator(".file-name", { hasText: sharedFileName }).waitFor({ timeout: 20_000 });
    const shared = await expectOk(await adminApi.get("/api/shared-files"), "list shared files");
    const sharedBody = await shared.json();
    assert.ok(
      sharedBody.files.some((file) => file.name === sharedFileName),
      "the shared file uploaded through the UI is visible to another session",
    );
    console.log("[e2e] shared folder upload is visible to the admin session");

    if (process.env.E2E_MOBILE === "1") {
      await employeeContext.close();
      employeePage = null;
      await mobileInput(browser, employeeApi);
    }
    console.log("E2E OK");
  } catch (error) {
    mkdirSync("test-results", { recursive: true });
    if (employeePage) await employeePage.screenshot({ path: "test-results/e2e-employee.png" }).catch(() => undefined);
    if (adminPage) await adminPage.screenshot({ path: "test-results/e2e-admin.png" }).catch(() => undefined);
    console.error("[e2e] FAILED", error);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => undefined);
    await adminApi.dispose().catch(() => undefined);
    await employeeApi.dispose().catch(() => undefined);
  }
}

void main();
