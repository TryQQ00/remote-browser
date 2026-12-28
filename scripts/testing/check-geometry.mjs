import { setTimeout as sleep } from "node:timers/promises";

// Only invoked on page.test via the isolated media-load.mjs runner.
// Validate the tab's DOM response and the actual decoded corner colour.
export async function checkGeometry(page, transport, phone, emit) {
  const active = name => page.locator('.tab.active .tab-title').filter({ hasText: name }).waitFor({ state: "attached" });
  const marker = async (popup = false) => {
    await page.waitForFunction(({ rgb, transport }) => {
      const screen = document.querySelector(".browser-screen").dataset;
      return screen.state === "playing" && screen.transport === transport && window.__rbLoad.marker(rgb);
    }, { rgb: popup ? [60,180,75] : [230,25,75], transport });
  };
  const at = async (x, y) => page.evaluate(({ x, y }) => {
    const box = document.querySelector(".browser-screen").getBoundingClientRect();
    const { width, height } = window.__rbLoad.viewport;
    const scale = Math.min(box.width / width, box.height / height);
    return [box.x + box.width / 2 + (x - .5) * width * scale,
      box.y + box.height / 2 + (y - .5) * height * scale];
  }, { x, y });
  const click = async (x, y) => {
    const args = await at(x, y);
    if (phone) await page.touchscreen.tap(...args);
    else await page.mouse.click(...args);
  };
  const check = async (name, x, y) => {
    await marker();
    await click(x, y);
    await active("geo-" + name);
    emit("geometry", { check: name });
  };
  const original = page.viewportSize();
  await page.getByRole("button", { name: "Новая вкладка", exact: true }).click();
  await sleep(600);
  const address = page.locator('input[aria-label="Адрес сайта"]');
  await address.fill("http://page.test/geometry.html");
  await sleep(150);
  await address.press("Enter");
  await active("rb-geometry");
  await check("iframe", .25, .25);
  await page.setViewportSize(phone ? { width: 844, height: 390 } : { width: 1183, height: 746 });
  await sleep(1100);
  await check("corner", .95, .95);
  await page.setViewportSize(original);
  await sleep(1100);
  await check("iframe", .25, .25);
  if (phone) return;
  await page.getByRole("button", { name: "Полноэкранный режим", exact: true }).click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await sleep(900);
  await check("corner", .95, .95);
  await page.evaluate(() => document.exitFullscreen());
  await sleep(900);
  await marker();
  await page.mouse.move(...await at(.2, .55));
  await page.mouse.down();
  await page.mouse.move(...await at(.8, .55), { steps: 12 });
  await page.mouse.up();
  await active("geo-drag");
  await page.mouse.wheel(0, 100);
  await active("geo-wheel");
  emit("geometry", { check: "fullscreen_drag_wheel" });
  // Keep the actual workstation clipboard untouched.
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard",
    { configurable: true, value: { readText: async () => "Проверка 42" } }));
  await click(.71, .25);
  await sleep(300);
  await page.keyboard.press("Control+Shift+v");
  await active("geo-paste");
  emit("geometry", { check: "clipboard_insert" });
  await click(.14, .715);
  await page.getByText("Страница запрашивает файл", { exact: true }).waitFor();
  await page.locator('input[type="file"]').last().setInputFiles({
    name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("fixture-upload"),
  });
  await active("geo-uploaded");
  emit("geometry", { check: "file_chooser" });
  await click(.71, .8);
  await active("geo-popup");
  emit("geometry", { check: "popup_active" });
  await marker(true);
  emit("geometry", { check: "popup_pixels" });
  await page.getByRole("button", { name: "Закрыть вкладку geo-popup", exact: true }).click();
  await page.getByRole("tab", { name: "geo-uploaded", exact: true }).click();
  await check("iframe", .25, .25);
  emit("geometry", { check: "popup_and_tab_return" });
}
