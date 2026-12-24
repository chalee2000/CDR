import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// Runs against the built single-file app: `npm run build && npm run e2e`.
// SHOT_DIR=<dir> saves screenshots; CDR_REAL_FILES=a.xlsx:b.xlsx additionally
// loads real exports (local verification only — never commit those files).
const APP = 'file://' + resolve('dist/index.html');
const SHOT_DIR = process.env.SHOT_DIR;
const TABS = ['ภาพรวม', 'คู่ติดต่อ', 'ช่วงเวลา', 'ผังไทม์ไลน์', 'Call burst', 'พื้นที่และการเดินทาง', 'อุปกรณ์', 'ผังเครือข่าย', 'เชื่อมโยงข้ามเป้าหมาย', 'รายการข้อมูล'];

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    // Map tiles are unreachable offline; that is expected, not an app error.
    if (m.type() === 'error' && !/ERR_|tile\.openstreetmap|Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  return errors;
}

async function shot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), fullPage: true });
}

/** Pixels that clearly differ between two screenshots of the same size (decoded by the browser). */
async function pixelsApart(page: Page, a: Buffer, b: Buffer): Promise<number> {
  return page.evaluate(
    async ([x, y]) => {
      const read = async (b64: string) => {
        const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
        const c = new OffscreenCanvas(img.width, img.height);
        const ctx = c.getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, img.width, img.height).data;
      };
      const [p, q] = await Promise.all([read(x), read(y)]);
      if (p.length !== q.length) return Infinity;
      let n = 0;
      for (let i = 0; i < p.length; i += 4) if (Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2])) > 40) n++;
      return n;
    },
    [a.toString('base64'), b.toString('base64')],
  );
}

async function openTab(page: Page, name: string) {
  await page.getByRole('tab', { name, exact: true }).click();
  await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
}

test('sample data: every tab renders without errors', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  await expect(page.getByRole('heading', { name: 'วิเคราะห์ CDR ในเบราว์เซอร์' })).toBeVisible();
  // The header says which build this is, so a stale page is easy to spot.
  await expect(page.getByTestId('build-time')).toHaveText(/^รุ่น \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
  await shot(page, '00-welcome');
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();

  const sidebar = page.getByRole('complementary', { name: 'ไฟล์และการตั้งค่า' });
  await expect(sidebar.locator('.ds-item')).toHaveCount(3);
  await expect(sidebar.getByText('0810000101', { exact: true })).toBeVisible();
  // Wall-clock times: the first sample record is 2026-07-01 even in a US time zone.
  await expect(sidebar.getByText('01/07/2026 – 31/08/2026').first()).toBeVisible();

  for (const [i, name] of TABS.entries()) {
    await openTab(page, name);
    await shot(page, `${String(i + 1).padStart(2, '0')}-${name}`);
  }

  // The other party's positions are squares, the target's circles.
  await openTab(page, 'พื้นที่และการเดินทาง');
  // AIS files have no cell coordinates: sites sit at their subdistrict's point.
  await expect(page.getByText(/วางไว้ที่จุดกลางของตำบลตามชื่อพื้นที่ในไฟล์/)).toBeVisible();
  await expect(page.getByRole('cell', { name: '≈ ตำบล' }).first()).toBeVisible();
  // The map opens on the whole country; its buttons zoom in to the sites and back.
  const mapBox = page.getByRole('region', { name: 'แผนที่เสาสัญญาณ' });
  const zoom = async () => Number(await mapBox.getAttribute('data-zoom'));
  await expect.poll(zoom).toBeGreaterThan(0);
  const country = await zoom();
  expect(country).toBeLessThanOrEqual(7);
  await mapBox.getByRole('button', { name: 'ซูมไปที่เสาของเป้าหมาย' }).click();
  await expect.poll(zoom).toBeGreaterThan(country);
  await mapBox.getByRole('button', { name: 'ดูทั้งประเทศไทย' }).click();
  await expect.poll(zoom).toBe(country);
  await page.getByRole('group', { name: 'ขอบเขตแผนที่' }).getByRole('button', { name: 'ทุกเป้าหมาย' }).click();
  await expect(page.locator('.peer-square').first()).toBeVisible();
  // The other party's squares share one slate fill, never a target's colour;
  // the border carries the target's colour.
  const fills = await page.locator('.peer-square span').evaluateAll((els) => [...new Set(els.map((e) => getComputedStyle(e).backgroundColor))]);
  expect(fills).toEqual(['rgb(47, 55, 71)']);
  const borders = await page.locator('.peer-square span').evaluateAll((els) => [...new Set(els.map((e) => getComputedStyle(e).borderTopColor))]);
  expect(borders).not.toContain('rgb(47, 55, 71)');
  // A name typed in for the other party shows next to its number.
  await page.locator('.peer-square').first().click({ force: true });
  const popup = page.locator('.leaflet-popup-content');
  const peerNo = /คู่สาย: (\S+) \(/.exec(await popup.innerText())![1];
  await page.getByTestId('profiles-input').setInputFiles({
    name: 'profiles.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'cdr-analyzer/profiles', version: 1, profiles: [{ number: peerNo, firstName: 'นายสมมติ', lastName: 'คู่สายทดสอบ' }] })),
  });
  await page.locator('.peer-square').first().click({ force: true });
  // The popup of the redrawn square replaces the old one, which fades out.
  await expect(popup).toHaveCount(1);
  await expect(popup).toContainText(`${peerNo} (`);
  await expect(popup).toContainText('นายสมมติ คู่สายทดสอบ');
  // Phone numbers, and only they, are green.
  const tels = popup.locator('.map-tel');
  const green = await tels.evaluateAll((els) => els.map((e) => [e.textContent, getComputedStyle(e).color]));
  expect(green.map(([n]) => n)).toContain(peerNo);
  for (const [n, colour] of green) {
    expect(n).toMatch(/^[+*#\d]+$/);
    expect(colour).toBe('rgb(11, 122, 62)');
  }
  // The name is bold dark purple, the warning that it is not the target's position dark orange.
  const look = (sel: string) => popup.locator(sel).evaluateAll((els) => els.map((e) => [e.textContent, getComputedStyle(e).color, getComputedStyle(e).fontWeight]));
  expect(await look('.map-name')).toEqual([['นายสมมติ คู่สายทดสอบ', 'rgb(91, 33, 182)', '700']]);
  expect(await look('.map-note')).toEqual([['ตำแหน่งของคู่สาย — ไม่ใช่ตำแหน่งของเป้าหมาย', 'rgb(179, 71, 0)', '400']]);
  expect(await popup.innerText()).not.toMatch(/[\uE000-\uE003]/);
  await page.keyboard.press('Escape');
  await page.getByLabel(/ตำแหน่งของคู่สาย/).uncheck();
  await expect(page.locator('.peer-square')).toHaveCount(0);
  // A target's place with at most five records lists each one with the other party.
  // The sites are drawn on a canvas: click the painted spots, one per few pixels.
  const shown = page.locator('.ds-item[aria-current="true"] .num');
  const before = (await shown.innerText()).trim();
  await page.locator('.ds-item .num', { hasText: '0820000202' }).click();
  await page.getByRole('group', { name: 'ขอบเขตแผนที่' }).getByRole('button', { name: 'เป้าหมายที่เลือก' }).click();
  await mapBox.getByRole('button', { name: 'ซูมไปที่เสาของเป้าหมาย' }).click();
  await page.waitForTimeout(800);
  const spots = await mapBox.locator('.leaflet-overlay-pane canvas').evaluate((cv: HTMLCanvasElement) => {
    const r = cv.getBoundingClientRect();
    const box = cv.closest('.map-box')!.getBoundingClientRect();
    const px = cv.getContext('2d')!.getImageData(0, 0, cv.width, cv.height).data;
    const out: [number, number][] = [];
    for (let y = 0; y < cv.height; y += 3)
      for (let x = 0; x < cv.width; x += 3) {
        if (px[(y * cv.width + x) * 4 + 3] < 200) continue;
        const cx = r.left + (x * r.width) / cv.width;
        const cy = r.top + (y * r.height) / cv.height;
        if (cx < box.left + 60 || cx > box.right - 10 || cy < box.top + 90 || cy > box.bottom - 30) continue;
        if (out.some(([ox, oy]) => Math.hypot(ox - cx, oy - cy) < 12)) continue;
        out.push([cx, cy]);
      }
    return out;
  });
  const popups: string[] = [];
  let greens: string[] = [];
  for (const [x, y] of spots) {
    // An open popup pans the map: frame the sites afresh before each click,
    // apart in time so two clicks never make a double click (which zooms).
    await mapBox.getByRole('button', { name: 'ซูมไปที่เสาของเป้าหมาย' }).click();
    await page.waitForTimeout(400);
    await page.mouse.click(x, y);
    if (await popup.count()) {
      popups.push(await popup.last().innerText());
      greens = await popup.last().locator('.map-tel').allInnerTexts();
      // The target's own place: no warning.
      await expect(popup.last().locator('.map-note')).toHaveCount(0);
      await page.locator('.leaflet-popup-close-button').last().click();
      await expect(popup).toHaveCount(0);
    }
    if (popups.some((t) => t.includes('ตลาดจำลองจตุจักร'))) break;
  }
  const small = popups.find((t) => t.includes('ตลาดจำลองจตุจักร'))!;
  expect(small).toContain('4 รายการ');
  // Each with its time, the other party (and the name typed in for it) and what it was.
  expect(small.split('\n').filter((l) => /^• \d\d\/\d\d\/\d{4} [\d:]+ · \d{10}( [^·]+)? · (โทร|ส่ง|รับ)/.test(l))).toHaveLength(4);
  // Green: the target's number and the other party's on each line.
  expect(greens).toHaveLength(5);
  expect(greens[0]).toBe('0820000202');
  await page.locator('.ds-item .num', { hasText: before }).click();

  // True/DTAC: which SIM wrote each row, and whose positions they are.
  await openTab(page, 'ภาพรวม');
  const sims = page.getByRole('table', { name: 'ตรวจเจ้าของพิกัดจาก IMSI' });
  await expect(sims).toContainText('520050000000303');
  await expect(sims.getByRole('row').filter({ hasText: '520050000000303' })).toContainText('ตำแหน่งของเป้าหมาย');
  await expect(sims).toContainText('(ไม่นับเป็นของเป้าหมาย)');
  // The investigator can settle a SIM's owner; everything is recomputed.
  const peerRow = sims.getByRole('row').filter({ hasText: 'อัตโนมัติ (คู่สาย)' }).first();
  const imsi = (await peerRow.getByRole('combobox').getAttribute('aria-label'))!.replace('เจ้าของ IMSI ', '');
  await sims.getByRole('combobox', { name: `เจ้าของ IMSI ${imsi}` }).selectOption('target');
  const row = sims.getByRole('row').filter({ has: page.getByRole('combobox', { name: `เจ้าของ IMSI ${imsi}` }) });
  await expect(row).toContainText('เป้าหมาย (กำหนดเอง)');
  await expect(row).toContainText('ระบบตัดสินว่าเป็นของคู่สาย');
  await expect(page.getByText('ผู้ใช้กำหนดเจ้าของ IMSI เอง 1 ค่า')).toBeVisible();
  await shot(page, 'imsi-manual');
  await sims.getByRole('combobox', { name: `เจ้าของ IMSI ${imsi}` }).selectOption('auto');
  await expect(row).not.toContainText('(กำหนดเอง)');
  await expect(page.getByText('ผู้ใช้กำหนดเจ้าของ IMSI เอง 1 ค่า')).toHaveCount(0);

  await openTab(page, 'เชื่อมโยงข้ามเป้าหมาย');
  await expect(page.getByRole('table', { name: 'ผู้ติดต่อร่วม' }).getByRole('button', { name: '0860000111' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'ผู้ติดต่อร่วม' }).getByRole('button', { name: '0950000222' })).toBeVisible();

  await openTab(page, 'คู่ติดต่อ');
  await page.getByRole('table', { name: 'ตารางคู่ติดต่อ' }).getByRole('button', { name: '0860000111' }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('ติดต่อกับเป้าหมาย 2 ราย')).toBeVisible();
  await shot(page, '09-drawer');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  await page.getByRole('group', { name: 'ธีม' }).getByRole('button', { name: 'มืด' }).click();
  for (const name of ['ภาพรวม', 'ช่วงเวลา', 'ผังเครือข่าย', 'พื้นที่และการเดินทาง']) {
    await openTab(page, name);
    await shot(page, `dark-${name}`);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await openTab(page, 'ภาพรวม');
  const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollW).toBeLessThanOrEqual(390);
  await shot(page, 'mobile-overview');

  expect(errors).toEqual([]);
});

test('link chart: search, details and a person profile saved to and opened from a file', async ({ page }, testInfo) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await openTab(page, 'ผังเครือข่าย');
  const toolbar = page.getByRole('toolbar', { name: 'เครื่องมือผัง' });
  await expect(toolbar).toBeVisible();
  // Five layouts, as investigation-chart users know them; each draws the chart.
  const layouts = toolbar.getByRole('group', { name: 'การจัดวาง' });
  for (const name of [/^Packed/, /^Hierarchy/, /^Organization/, /^แรงดึงดูด/, /^Peacock/]) {
    await layouts.getByRole('button', { name }).click();
    await expect(layouts.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('img', { name: /^ผังความเชื่อมโยง \d/ })).toBeVisible();
  }

  await page.getByLabel('ค้นหาเลขหมาย ชื่อ หรือเลขบัตรในผัง').fill('0860000111');
  await toolbar.getByRole('button', { name: 'ค้นหา', exact: true }).click();
  const panel = page.getByRole('region', { name: 'รายละเอียดเลขหมาย' });
  await expect(panel).toContainText('ผู้ติดต่อร่วม 2 เป้าหมาย');

  // A made-up picture drawn in the browser (no real person).
  const painter = await page.context().newPage();
  await painter.setContent('<div id="a" style="width:240px;height:240px;background:linear-gradient(135deg,#6aa0d8,#2a4f7a)"></div>');
  const picture = await painter.locator('#a').screenshot();
  await painter.close();

  await panel.getByRole('button', { name: 'เพิ่มชื่อ ที่อยู่ ประวัติคดี และรูป' }).click();
  const dialog = page.getByRole('dialog', { name: /ข้อมูลบุคคลของเลข/ });
  await dialog.getByLabel('ชื่อ (รวมคำนำหน้า)').fill('นายทดสอบ');
  await dialog.getByLabel('นามสกุล').fill('ตัวอย่าง');
  // A fictitious ID: a wrong check digit is flagged, the right one is not.
  const nid = dialog.getByLabel('เลขบัตรประชาชน');
  await nid.fill('1111111111111');
  await expect(dialog).toContainText('หลักสุดท้ายไม่ตรงกับเลขตรวจสอบ');
  await nid.fill('1-1111-11111-11-9');
  await expect(dialog).not.toContainText('หลักสุดท้ายไม่ตรงกับเลขตรวจสอบ');
  await dialog.getByLabel('ที่อยู่').fill('ที่อยู่สมมติ');
  await dialog.getByLabel('ประวัติคดีอาญา (บรรทัดละ 1 คดี)').fill('คดีสมมติ');
  await dialog.getByLabel('พิกัดรับพัสดุ (บรรทัดละ 1 จุด)').fill('13.7563, 100.5018 (จุดสมมติ)');
  await page.getByTestId('photo-input').setInputFiles({ name: 'picture.png', mimeType: 'image/png', buffer: picture });
  await expect(dialog.locator('img.person-photo')).toBeVisible();
  await dialog.getByRole('button', { name: 'บันทึก', exact: true }).click();
  await expect(panel).toContainText('นายทดสอบ ตัวอย่าง');
  await expect(panel).toContainText('ประวัติคดีอาญา 1 รายการ');
  await expect(panel).toContainText('เลขบัตรประชาชน: 1-1111-11111-11-9');
  await expect(panel).toContainText('พิกัดรับพัสดุ13.7563, 100.5018 (จุดสมมติ)');
  // The chart can be searched by the ID too.
  const search = page.getByLabel('ค้นหาเลขหมาย ชื่อ หรือเลขบัตรในผัง');
  await search.fill('0810000101');
  await toolbar.getByRole('button', { name: 'ค้นหา', exact: true }).click();
  await expect(panel).not.toContainText('เลขบัตรประชาชน');
  await search.fill('1111111111119');
  await toolbar.getByRole('button', { name: 'ค้นหา', exact: true }).click();
  await expect(panel).toContainText('เลขบัตรประชาชน: 1-1111-11111-11-9');
  await expect(page.getByRole('table', { name: 'ตัวชี้วัดเครือข่าย' })).toContainText('นายทดสอบ ตัวอย่าง');
  await shot(page, '10-link-profile');

  // Double click on the chart works like the full-screen button, and back.
  const mainChart = page.getByRole('img', { name: /^ผังความเชื่อมโยง \d/ });
  await mainChart.dblclick({ position: { x: 20, y: 60 } });
  await expect(toolbar.getByRole('button', { name: 'ออกจากเต็มจอ' })).toBeVisible();
  await mainChart.dblclick({ position: { x: 20, y: 60 } });
  await expect(toolbar.getByRole('button', { name: 'เต็มจอ', exact: true })).toBeVisible();

  // The chart (with the photo drawn in it) still exports as an image.
  const image = page.waitForEvent('download');
  await toolbar.getByRole('button', { name: 'บันทึกภาพ PNG' }).click();
  expect((await image).suggestedFilename()).toBe('cdr-network.png');

  const sidebar = page.getByRole('complementary', { name: 'ไฟล์และการตั้งค่า' });
  await expect(sidebar).toContainText('ยังไม่ได้บันทึก');
  const saved = page.waitForEvent('download');
  await sidebar.getByRole('button', { name: 'บันทึกเป็นไฟล์' }).click();
  const file = await saved;
  expect(file.suggestedFilename()).toMatch(/^CDR-profiles_\d{8}-\d{4}\.json$/);
  const path = testInfo.outputPath('profiles.json');
  await file.saveAs(path);
  const json = JSON.parse(readFileSync(path, 'utf8'));
  expect(json.profiles.map((p: { number: string }) => p.number)).toEqual(['0860000111']);
  expect(json.profiles[0].photo).toMatch(/^data:image\/jpeg;base64,/);
  expect(json.profiles[0].nationalId).toBe('1111111111119');
  expect(json.profiles[0].parcelLocation).toBe('13.7563, 100.5018 (จุดสมมติ)');
  await expect(sidebar).not.toContainText('ยังไม่ได้บันทึก');

  // Nothing is kept by the browser: a new page starts empty until the file is opened.
  await page.reload();
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await expect(sidebar).not.toContainText('ข้อมูลบุคคล (1)');
  await page.getByTestId('profiles-input').setInputFiles(path);
  await expect(sidebar).toContainText('ข้อมูลบุคคล (1)');

  await openTab(page, 'คู่ติดต่อ');
  const contacts = page.getByRole('table', { name: 'ตารางคู่ติดต่อ' });
  await expect(contacts).toContainText('นายทดสอบ ตัวอย่าง');
  await contacts.getByRole('button', { name: '0860000111' }).first().click();
  const drawer = page.getByRole('dialog', { name: /0860000111/ });
  const egoChart = drawer.getByRole('img', { name: 'ผังความเชื่อมโยงของ 0860000111' });
  await expect(egoChart).toBeVisible();
  await expect(drawer).toContainText('คดีสมมติ');
  await expect(drawer).toContainText('1-1111-11111-11-9');
  // Double click shows the chart full screen; double click again goes back.
  const exitFull = page.getByRole('button', { name: 'ออกจากเต็มจอ' });
  await egoChart.dblclick({ position: { x: 20, y: 60 } });
  await expect(exitFull).toBeVisible();
  await expect.poll(async () => (await egoChart.boundingBox())!.height).toBeGreaterThan(600);
  await egoChart.dblclick({ position: { x: 20, y: 60 } });
  await expect(exitFull).toHaveCount(0);
  await expect.poll(async () => (await egoChart.boundingBox())!.height).toBe(280);
  // Esc leaves full screen only: the number's details stay open.
  await egoChart.dblclick({ position: { x: 20, y: 60 } });
  await expect(exitFull).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(exitFull).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');

  await openTab(page, 'เชื่อมโยงข้ามเป้าหมาย');
  await expect(page.getByRole('img', { name: /^ผังผู้ติดต่อร่วม/ })).toBeVisible();
  // The chart of shared contacts has the same choice of layouts.
  const crossLayouts = page.getByRole('group', { name: 'การจัดวาง' });
  await crossLayouts.getByRole('button', { name: /^Hierarchy/ }).click();
  await expect(crossLayouts.getByRole('button', { name: /^Hierarchy/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: /^ผังผู้ติดต่อร่วม/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('link chart: pick numbers with a box, move them together, keep and put back', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await page.getByRole('status').filter({ hasText: 'โหลดข้อมูลตัวอย่าง' }).getByRole('button', { name: 'ปิด' }).click();
  await openTab(page, 'ผังเครือข่าย');
  const toolbar = page.getByRole('toolbar', { name: 'เครื่องมือผัง' });
  const chart = page.getByRole('img', { name: /^ผังความเชื่อมโยง \d/ });
  const total = Number(/ผังความเชื่อมโยง (\d+) เลขหมาย/.exec((await chart.getAttribute('aria-label')) ?? '')![1]);
  const tools = page.getByRole('group', { name: 'การลากบนผัง' });
  const status = page.locator('.net-box').getByRole('status');
  // Dragging empty space draws a selection box by default.
  await expect(tools.getByRole('button', { name: 'ลากเลือก' })).toHaveAttribute('aria-pressed', 'true');

  await chart.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await page.waitForTimeout(500);
  const box = (await chart.boundingBox())!;
  const look = async () => {
    await page.mouse.move(box.x + box.width - 3, box.y + 3);
    await page.waitForTimeout(700);
    return chart.screenshot();
  };
  const drag = async (from: [number, number], to: [number, number], button: 'left' | 'right' = 'left') => {
    await page.mouse.move(...from);
    await page.mouse.down({ button });
    await page.mouse.move(...to, { steps: 8 });
    await page.mouse.up({ button });
  };
  const empty: [number, number] = [box.x + 150, box.y + 200];

  // A right drag moves the view and picks nothing; "fit" brings it back.
  const start = await look();
  await drag(empty, [empty[0] + 80, empty[1] + 60], 'right');
  expect((await look()).equals(start)).toBe(false);
  await expect(status).toHaveText('');
  await toolbar.getByRole('button', { name: 'พอดีกรอบ' }).click();
  expect((await look()).equals(start)).toBe(true);

  // A box over the whole chart picks every number.
  await drag([box.x + box.width - 4, box.y + box.height - 4], [box.x + 4, box.y + 4]);
  await expect(status).toContainText(`เลือก ${total} เลขหมาย`);

  // Dragging one of them moves them all (a searched number is centred left of its panel).
  await page.getByLabel('ค้นหาเลขหมาย ชื่อ หรือเลขบัตรในผัง').fill('0860000111');
  await toolbar.getByRole('button', { name: 'ค้นหา', exact: true }).click();
  await expect(page.getByRole('region', { name: 'รายละเอียดเลขหมาย' })).toBeVisible();
  const before = await look();
  const centre: [number, number] = [box.x + (box.width - 330) / 2, box.y + box.height / 2];
  await drag(centre, [centre[0] + 60, centre[1] + 40]);
  await expect(status).toContainText(`ย้ายแล้ว ${total} เลขหมาย`);
  const moved = await look();
  expect(moved.equals(before)).toBe(false);

  // Redrawing the chart keeps the moves.
  const labels = toolbar.getByRole('button', { name: 'ป้ายชื่อทุกเลข' });
  await labels.click();
  await labels.click();
  expect((await look()).equals(moved)).toBe(true);

  // Put back: the chart is as it was before the move.
  await page.getByRole('button', { name: 'คืนตำแหน่งเดิม' }).click();
  await expect(status).not.toContainText('ย้ายแล้ว');
  expect((await look()).equals(before)).toBe(true);
  await page.getByRole('button', { name: 'ยกเลิกการเลือก' }).click();
  await expect(status).toHaveText('');

  // Hierarchy draws right-angled links; picking and moving works there too,
  // and its links are worked out again for the new places.
  const layouts = toolbar.getByRole('group', { name: 'การจัดวาง' });
  await layouts.getByRole('button', { name: /^Hierarchy/ }).click();
  await page.waitForTimeout(500);
  await drag([box.x + box.width - 4, box.y + box.height - 4], [box.x + 4, box.y + 4]);
  await expect(status).toContainText(`เลือก ${total} เลขหมาย`);
  await toolbar.getByRole('button', { name: 'ค้นหา', exact: true }).click();
  const tree = await look();
  await drag(centre, [centre[0] - 50, centre[1] + 30]);
  await expect(status).toContainText(`ย้ายแล้ว ${total} เลขหมาย`);
  expect(await pixelsApart(page, await look(), tree)).toBeGreaterThan(10000);
  // Put back, the picture is the same but for anti-aliasing where lines cross.
  await page.getByRole('button', { name: 'คืนตำแหน่งเดิม' }).click();
  expect(await pixelsApart(page, await look(), tree)).toBeLessThan(1000);
  // The org chart too: its spines and stubs follow the moved numbers.
  await layouts.getByRole('button', { name: /^Organization/ }).click();
  await page.waitForTimeout(500);
  await drag([box.x + box.width - 4, box.y + box.height - 4], [box.x + 4, box.y + 4]);
  await expect(status).toContainText(`เลือก ${total} เลขหมาย`);
  await toolbar.getByRole('button', { name: 'ค้นหา', exact: true }).click();
  const org = await look();
  await drag(centre, [centre[0] + 40, centre[1] - 30]);
  await expect(status).toContainText(`ย้ายแล้ว ${total} เลขหมาย`);
  expect(await pixelsApart(page, await look(), org)).toBeGreaterThan(10000);
  await layouts.getByRole('button', { name: /^Peacock/ }).click();
  await expect(status).toHaveText('');

  // The other tool drags the view with the left button, and is remembered.
  await tools.getByRole('button', { name: 'เลื่อนผัง' }).click();
  const still = await look();
  await drag(empty, [empty[0] + 80, empty[1] + 60]);
  expect((await look()).equals(still)).toBe(false);
  await expect(status).toHaveText('');
  await page.reload();
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await openTab(page, 'ผังเครือข่าย');
  await expect(page.getByRole('group', { name: 'การลากบนผัง' }).getByRole('button', { name: 'เลื่อนผัง' })).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});

test('file panel: put away from the top bar or its own button, shown again, remembered', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  const side = page.getByRole('complementary', { name: 'ไฟล์และการตั้งค่า' });
  // Without a file the panel is the way in: there is nothing to hide yet.
  await expect(side).toBeVisible();
  await expect(page.getByRole('button', { name: /ซ่อนแถบไฟล์/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();

  // On the top bar the button sits right after the privacy note, before the backup menu,
  // and at a middling width nothing overflows into its neighbour.
  await page.setViewportSize({ width: 1050, height: 800 });
  const note = page.locator('.topbar .privacy');
  const toggleButton = page.getByRole('button', { name: /ซ่อนแถบไฟล์/ });
  const backupButton = page.getByRole('button', { name: /สำรอง\/กู้ไฟล์/ });
  const [noteBox, toggleBox, backupBox] = await Promise.all([note.boundingBox(), toggleButton.boundingBox(), backupButton.boundingBox()]);
  expect(noteBox!.x + noteBox!.width).toBeLessThanOrEqual(toggleBox!.x + 1);
  expect(toggleBox!.x + toggleBox!.width).toBeLessThanOrEqual(backupBox!.x + 1);
  // Nothing in the bar runs past the screen or spills over a neighbour, at any middling width.
  for (const width of [1050, 900, 700, 600]) {
    await page.setViewportSize({ width, height: 800 });
    const fit = await page.evaluate((w) => {
      const bar = document.querySelector('.topbar')!;
      const items = [...bar.children].filter((e) => (e as HTMLElement).offsetWidth > 0 && !e.classList.contains('spacer'));
      return {
        doc: document.documentElement.scrollWidth <= w,
        inside: items.every((e) => e.getBoundingClientRect().right <= w),
        // A control whose content is wider than itself spills over the next one.
        clean: [...bar.querySelectorAll('.privacy, .btn, .seg, .seg button')].every((e) => e.scrollWidth <= e.clientWidth + 1),
      };
    }, width);
    expect(fit, `top bar at ${width}px`).toEqual({ doc: true, inside: true, clean: true });
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  const main = page.getByRole('main');
  const narrow = (await main.boundingBox())!.width;
  await page.getByRole('button', { name: /ซ่อนแถบไฟล์/ }).click();
  await expect(side).toBeHidden();
  await expect.poll(async () => (await main.boundingBox())!.width).toBeGreaterThan(narrow + 250);
  const toggle = page.getByRole('button', { name: /แสดงแถบไฟล์/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // The choice survives a reload (a preference, like the theme); the data does not.
  await page.reload();
  await expect(side).toBeVisible();
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await expect(side).toBeHidden();

  await page.getByRole('button', { name: /แสดงแถบไฟล์/ }).click();
  await expect(side).toBeVisible();
  await expect(side.getByText('เป้าหมาย (3)')).toBeVisible();

  // The button in the panel's corner does the same; the keyboard lands on the top bar.
  await side.getByRole('button', { name: /ซ่อนแถบนี้/ }).click();
  await expect(side).toBeHidden();
  await expect(page.getByRole('button', { name: /แสดงแถบไฟล์/ })).toBeFocused();
  await page.getByRole('button', { name: /แสดงแถบไฟล์/ }).click();
  await expect(side).toBeVisible();
  expect(errors).toEqual([]);
});

test('call burst tab: bursts, burst details and bursts of several targets at once', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await openTab(page, 'Call burst');
  const table = page.getByRole('table', { name: 'รายการช่วงติดต่อถี่' });
  await expect(table).toBeVisible();
  await expect(page.getByRole('img', { name: /^กราฟเวลาที่เกิดการติดต่อถี่/ })).toBeVisible();

  // B's late-night burst on 2026-08-05: six calls in eight minutes.
  const row = table.getByRole('row').filter({ hasText: '05/08/2026' }).filter({ hasText: '0820000202' });
  await row.getByRole('button', { name: 'ดูรายละเอียด' }).click();
  const detail = page.getByRole('region', { name: 'รายละเอียดช่วงติดต่อถี่' });
  await expect(detail.getByRole('img', { name: /^ผังการติดต่อในช่วง/ })).toBeVisible();
  expect(await detail.getByRole('table', { name: 'รายการในช่วงติดต่อถี่' }).getByRole('row').count()).toBeGreaterThanOrEqual(7);

  // A bursts the same night: listed as a candidate of simultaneous activity.
  const together = page.getByRole('table', { name: 'ติดต่อถี่พร้อมกัน' });
  await expect(together).toContainText('0810000101');
  await expect(together).toContainText('0820000202');
  await shot(page, '11-call-burst');

  await page.getByRole('group', { name: 'สิ่งที่นับ' }).getByRole('button', { name: 'เฉพาะการโทร' }).click();
  await expect(table).toBeVisible();
  expect(errors).toEqual([]);
});

test('backup menu: the whole session to a password-protected file and back', async ({ page }, testInfo) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  const menuButton = page.getByRole('button', { name: 'สำรอง/กู้ไฟล์' });
  const menu = page.getByRole('menu', { name: 'สำรองและกู้ไฟล์งาน' });
  // Nothing to back up on an empty page, but a backup can always be restored.
  await menuButton.click();
  await expect(menu.getByRole('menuitem', { name: /สำรองไฟล์/ })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: /กู้ไฟล์/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(menuButton).toBeFocused();

  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  const sidebar = page.getByRole('complementary', { name: 'ไฟล์และการตั้งค่า' });
  await expect(sidebar.locator('.ds-item')).toHaveCount(3);

  // An alias, a person and a changed setting: all part of the session.
  await sidebar.getByRole('button', { name: 'ตั้งชื่อเรียก 0810000101' }).click();
  await sidebar.getByLabel('ชื่อเรียกของเป้าหมาย').fill('นาย ก. (สมมติ)');
  await sidebar.getByLabel('ชื่อเรียกของเป้าหมาย').press('Enter');
  await sidebar.getByRole('button', { name: 'ข้อมูลบุคคลของ 0820000202' }).click();
  const profile = page.getByRole('dialog', { name: /ข้อมูลบุคคลของเลข/ });
  await profile.getByLabel('ชื่อ (รวมคำนำหน้า)').fill('นายสำรอง');
  await profile.getByLabel('นามสกุล').fill('ทดสอบ');
  await profile.getByRole('button', { name: 'บันทึก', exact: true }).click();
  await expect(sidebar).toContainText('ยังไม่ได้บันทึก');
  await openTab(page, 'Call burst');
  await page.getByLabel('จำนวนครั้งขั้นต่ำ').fill('4');

  await menuButton.click();
  await menu.getByRole('menuitem', { name: /สำรองไฟล์/ }).click();
  const dialog = page.getByRole('dialog', { name: 'สำรองไฟล์งาน' });
  await expect(dialog).toContainText('3 เป้าหมาย (ตั้งชื่อเรียก 1)');
  const save = dialog.getByRole('button', { name: 'บันทึกไฟล์สำรอง' });
  await dialog.getByLabel('รหัสผ่าน', { exact: true }).fill('ทดสอบ-1234');
  await expect(save).toBeDisabled();
  await dialog.getByLabel('ยืนยันรหัสผ่าน').fill('ทดสอบ-1234');
  await shot(page, '12-backup');
  const download = page.waitForEvent('download');
  await save.click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^CDR-backup_\d{8}-\d{4}\.cdrbak$/);
  const path = testInfo.outputPath('session.cdrbak');
  await file.saveAs(path);
  const bytes = readFileSync(path);
  expect(bytes.subarray(0, 6).toString('latin1')).toBe('CDRBAK');
  expect(bytes.includes(Buffer.from('0810000101'))).toBe(false);
  await expect(dialog).toHaveCount(0);
  await expect(sidebar).not.toContainText('ยังไม่ได้บันทึก');

  // A fresh page holds nothing until the backup is opened. Settings are a
  // browser preference, so put them back first to see the backup restore them.
  await page.reload();
  await sidebar.getByText('การตั้งค่าการวิเคราะห์').click();
  await sidebar.getByRole('button', { name: 'คืนค่าเริ่มต้น' }).click();
  await expect(sidebar.getByLabel('โทรถี่ ≥ ครั้ง')).toHaveValue('5');
  // Escape still reaches other parts of the page while no dialog is open.
  await sidebar.getByText('การตั้งค่าการวิเคราะห์').click();

  const chooser = page.waitForEvent('filechooser');
  await menuButton.click();
  await menu.getByRole('menuitem', { name: /กู้ไฟล์/ }).click();
  await (await chooser).setFiles(path);
  const restore = page.getByRole('dialog', { name: 'กู้ไฟล์จากไฟล์สำรอง' });
  await expect(restore).toContainText('มีรหัสผ่าน');
  await restore.getByLabel('รหัสผ่านของไฟล์สำรอง').fill('wrong password');
  await restore.getByRole('button', { name: 'เปิดไฟล์' }).click();
  await expect(restore.getByRole('alert')).toContainText('รหัสผ่านไม่ถูกต้อง');
  await restore.getByLabel('รหัสผ่านของไฟล์สำรอง').fill('ทดสอบ-1234');
  await restore.getByLabel('รหัสผ่านของไฟล์สำรอง').press('Enter');
  await expect(restore).toContainText('3 ราย จาก 3 ไฟล์');
  await expect(restore).toContainText('นาย ก. (สมมติ)');
  await shot(page, '13-restore');
  await restore.getByRole('button', { name: 'กู้ไฟล์', exact: true }).click();
  await expect(restore).toHaveCount(0);

  await expect(sidebar.locator('.ds-item')).toHaveCount(3);
  await expect(sidebar).toContainText('นาย ก. (สมมติ)');
  await expect(sidebar).toContainText('นายสำรอง ทดสอบ');
  await expect(sidebar).toContainText('ข้อมูลบุคคล (1)');
  await expect(sidebar).not.toContainText('ยังไม่ได้บันทึก');
  await expect(sidebar.getByLabel('โทรถี่ ≥ ครั้ง')).toHaveValue('4');
  for (const name of TABS) await openTab(page, name);

  // A backup dropped on the CDR import area is restored, not read as a table.
  await page.getByTestId('file-input').setInputFiles(path);
  await expect(restore).toBeVisible();
  await restore.getByLabel('รหัสผ่านของไฟล์สำรอง').fill('ทดสอบ-1234');
  await restore.getByRole('button', { name: 'เปิดไฟล์' }).click();
  await expect(restore).toContainText('งานที่เปิดอยู่ตอนนี้ (เป้าหมาย 3 ราย');
  await page.keyboard.press('Escape');
  await expect(restore).toHaveCount(0);
  await expect(sidebar.locator('.ds-item')).toHaveCount(3);

  await page.setViewportSize({ width: 390, height: 844 });
  await menuButton.click();
  const box = await menu.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await menu.getByRole('menuitem', { name: /สำรองไฟล์/ }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(page, 'mobile-backup');
  await dialog.getByRole('button', { name: 'ยกเลิก' }).click();
  expect(errors).toEqual([]);
});

test('swimlane timeline: lanes, events and highlights, a PNG, and a backup that keeps them', async ({ page }, testInfo) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  await openTab(page, 'ผังไทม์ไลน์');
  const period = page.getByRole('group', { name: 'ช่วงเวลาที่แสดง' });
  const table = page.getByRole('table', { name: 'ลำดับเหตุการณ์ในผังไทม์ไลน์' });
  const lanes = page.locator('.lane-item');
  // It opens on the day with the most calls between the lanes: the targets and their shared contacts.
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-22');
  await expect(lanes).toHaveCount(5);
  await expect(lanes.nth(3)).toContainText('คู่สาย');
  // A colour per person, the contacts too, so their arrows tell apart.
  const bars = await lanes.locator('.lane-bar').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
  expect(new Set(bars).size).toBe(5);
  await expect(table).toContainText('ไม่มีบันทึก');
  await shot(page, 'swimlane-day');
  // Taking lanes off, or putting the default ones back, keeps the day on screen.
  await page.getByRole('button', { name: 'นำแถว 0950000222 ออกจากผัง' }).click();
  await page.getByRole('button', { name: 'นำแถว 0860000111 ออกจากผัง' }).click();
  await expect(lanes).toHaveCount(3);
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-22');
  await page.getByRole('button', { name: 'คืนค่าเริ่มต้น' }).click();
  await expect(lanes).toHaveCount(5);
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-22');

  // A call between two targets is in both their files but drawn once, caller first.
  await period.getByLabel('วันที่').fill('2026-07-04');
  const bc = table.getByRole('row').filter({ hasText: '0630000303' }).filter({ hasText: /^.*0820000202.*$/ }).filter({ hasText: '122 วินาที' });
  await expect(bc).toHaveCount(1);
  await expect(bc.getByRole('cell').nth(3)).toHaveText('0820000202');
  await expect(bc.getByRole('cell').nth(4)).toHaveText('0630000303');
  await expect(bc).toContainText(/\(ไฟล์ .*0820000202.*\(ไฟล์ .*0630000303/);
  await period.getByRole('button', { name: 'ช่วงถัดไป' }).click();
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-07-05');
  await period.getByRole('button', { name: 'วันที่ติดต่อกันมากที่สุด' }).click();
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-22');

  // An event on a lane of its own, typed in by hand.
  const eventForm = page.getByRole('form', { name: 'เพิ่มเหตุการณ์' });
  await eventForm.getByLabel('ชื่อแถวใหม่').fill('รับพัสดุ (สมมติ)');
  await eventForm.getByLabel('วันเวลา').fill('2026-08-22T15:06');
  await eventForm.getByLabel('ชื่อเหตุการณ์').fill('รับพัสดุที่สาขาจำลอง');
  await eventForm.getByRole('button', { name: 'เพิ่มเหตุการณ์' }).click();
  const eventList = page.getByRole('list', { name: 'เหตุการณ์ที่กรอก' });
  await expect(eventList).toContainText('รับพัสดุที่สาขาจำลอง');
  await expect(lanes).toHaveCount(6);
  await expect(lanes.last()).toContainText('รับพัสดุ (สมมติ)');
  await expect(table.getByRole('row').filter({ hasText: 'รับพัสดุที่สาขาจำลอง' })).toContainText('22/08/2026 15:06:00');
  // Edited from its list; an end makes it a period.
  await eventList.getByRole('button', { name: 'แก้ไข รับพัสดุที่สาขาจำลอง' }).click();
  const editForm = page.getByRole('form', { name: 'แก้ไขเหตุการณ์' });
  await editForm.getByLabel('ถึง (ถ้าเป็นช่วงเวลา)').fill('2026-08-22T15:00');
  await editForm.getByRole('button', { name: 'บันทึกการแก้ไข' }).click();
  await expect(editForm.getByRole('alert')).toHaveText('เวลาสิ้นสุดต้องอยู่หลังเวลาเริ่ม');
  await editForm.getByLabel('ถึง (ถ้าเป็นช่วงเวลา)').fill('2026-08-22T15:40');
  await editForm.getByRole('button', { name: 'บันทึกการแก้ไข' }).click();
  await expect(eventList.getByRole('listitem')).toHaveCount(1);
  await expect(eventList).toContainText('22/08/2026 15:06 – 22/08/2026 15:40');

  // A highlighted period.
  const hlForm = page.getByRole('form', { name: 'เพิ่มไฮไลต์' });
  await hlForm.getByLabel('ตั้งแต่').fill('2026-08-22T14:00');
  await hlForm.getByLabel('ถึง').fill('2026-08-22T16:00');
  await hlForm.getByLabel('ชื่อไฮไลต์').fill('ช่วงรับพัสดุ (สมมติ)');
  await hlForm.getByRole('button', { name: 'เพิ่มไฮไลต์' }).click();
  await expect(page.getByRole('list', { name: 'ไฮไลต์ที่กรอก' })).toContainText('ช่วงรับพัสดุ (สมมติ)');

  // More lanes: a suggested contact, a handset typed in, then one taken off and the order changed.
  const pick = page.getByLabel('เลือกแถวที่จะเพิ่ม');
  const firstContact = await pick.locator('optgroup[label="คู่สายที่ติดต่อในช่วงที่แสดง"] option').first().getAttribute('value');
  await pick.selectOption(firstContact!);
  await page.getByRole('button', { name: 'เพิ่มแถว' }).click();
  await expect(lanes).toHaveCount(7);
  await page.getByLabel('ชนิดของแถวที่พิมพ์').selectOption('imei');
  await page.getByLabel('เบอร์ IMEI หรือชื่อแถวที่จะเพิ่ม').fill('1234');
  await page.getByRole('button', { name: 'เพิ่ม', exact: true }).click();
  await expect(page.getByText('IMEI ต้องมีตัวเลขอย่างน้อย 14 หลัก')).toBeVisible();
  await page.getByLabel('เบอร์ IMEI หรือชื่อแถวที่จะเพิ่ม').fill('3566660000303005');
  await page.getByRole('button', { name: 'เพิ่ม', exact: true }).click();
  await expect(lanes).toHaveCount(8);
  await expect(lanes.last()).toContainText('356666000030302');
  await expect(lanes.last()).toContainText('ใช้กับ 0630000303');
  await page.getByRole('button', { name: 'นำแถว 0860000111 ออกจากผัง' }).click();
  await expect(lanes).toHaveCount(7);
  await page.getByRole('button', { name: 'เลื่อนแถว 0630000303 ขึ้น' }).click();
  await expect(lanes.first()).toContainText('0810000101');
  await expect(lanes.nth(1)).toContainText('0630000303');
  await shot(page, 'swimlane-edited');

  // The picture of the chart.
  const png = page.waitForEvent('download');
  await page.getByRole('button', { name: 'บันทึกภาพ PNG' }).click();
  const pic = await png;
  expect(pic.suggestedFilename()).toBe('cdr-swimlane-2026-08-22.png');
  const picPath = testInfo.outputPath('swimlane.png');
  await pic.saveAs(picPath);
  expect(readFileSync(picPath).subarray(1, 4).toString('latin1')).toBe('PNG');

  // Full screen: the period bar and the chart together, the lanes taller to fill it.
  const chartImg = page.getByRole('img', { name: /^ผังไทม์ไลน์แบบแถว/ });
  const normalH = (await chartImg.boundingBox())!.height;
  await page.getByRole('button', { name: 'เต็มจอ', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ออกจากเต็มจอ' })).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement?.classList.contains('sl-stage'))).toBe(true);
  await expect.poll(async () => (await chartImg.boundingBox())!.height).toBeGreaterThan(normalH + 60);
  await period.getByRole('button', { name: 'ช่วงถัดไป' }).click();
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-23');
  await period.getByRole('button', { name: 'ช่วงก่อนหน้า' }).click();
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-22');
  await shot(page, 'swimlane-full');
  // Esc goes back, to the usual size.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'เต็มจอ', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect.poll(async () => (await chartImg.boundingBox())!.height).toBe(normalH);
  // A double click on the chart, there and back.
  await chartImg.dblclick({ position: { x: 600, y: 18 } });
  await expect(page.getByRole('button', { name: 'ออกจากเต็มจอ' })).toBeVisible();
  await chartImg.dblclick({ position: { x: 600, y: 18 } });
  await expect(page.getByRole('button', { name: 'เต็มจอ', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // A lane clicked on a full screen leaves it to show that number's details.
  await chartImg.dblclick({ position: { x: 600, y: 18 } });
  await expect(page.getByRole('button', { name: 'ออกจากเต็มจอ' })).toBeVisible();
  await expect.poll(async () => (await chartImg.boundingBox())!.height).toBeGreaterThan(normalH + 60);
  await chartImg.click({ position: { x: 60, y: 50 } });
  await expect(page.getByRole('dialog', { name: /0810000101/ })).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(page.getByRole('button', { name: 'เต็มจอ', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Nothing of it is kept by the browser; a backup keeps it all.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(stored).not.toContain('รับพัสดุ');
  await page.getByRole('button', { name: 'สำรอง/กู้ไฟล์' }).click();
  await page.getByRole('menu', { name: 'สำรองและกู้ไฟล์งาน' }).getByRole('menuitem', { name: /สำรองไฟล์/ }).click();
  const dialog = page.getByRole('dialog', { name: 'สำรองไฟล์งาน' });
  await expect(dialog).toContainText('เหตุการณ์ 1 รายการ · ไฮไลต์ 1 ช่วง');
  await dialog.getByLabel('ตั้งรหัสผ่านป้องกันไฟล์ (แนะนำ)').uncheck();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'บันทึกไฟล์สำรอง' }).click();
  const path = testInfo.outputPath('timeline.cdrbak');
  await (await download).saveAs(path);

  await page.reload();
  await page.getByTestId('file-input').setInputFiles(path);
  const restore = page.getByRole('dialog', { name: 'กู้ไฟล์จากไฟล์สำรอง' });
  await expect(restore).toContainText('เหตุการณ์ 1 รายการ · ไฮไลต์ 1 ช่วง');
  await restore.getByRole('button', { name: 'กู้ไฟล์', exact: true }).click();
  await openTab(page, 'ผังไทม์ไลน์');
  await expect(period.getByLabel('วันที่')).toHaveValue('2026-08-22');
  await expect(lanes).toHaveCount(7);
  await expect(lanes.nth(1)).toContainText('0630000303');
  await expect(page.getByRole('list', { name: 'เหตุการณ์ที่กรอก' })).toContainText('รับพัสดุที่สาขาจำลอง');
  await expect(page.getByRole('list', { name: 'ไฮไลต์ที่กรอก' })).toContainText('ช่วงรับพัสดุ (สมมติ)');

  // On a phone the page still fits the screen, once the chart has followed its new width.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(page, 'mobile-swimlane');
  expect(errors).toEqual([]);
});

test('swimlane timeline: zoomed into thousands of records, nothing is drawn over the lane names or left behind', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(APP);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  // Besides the samples (July and August), an invented target and invented peers in the AIS layout:
  // 3,600 calls 30 minutes apart from 1 September, all with numbers off the chart, so the dots on
  // the lanes are more than ECharts draws in one go.
  const head = ['START_DATETIME', 'END_DATETIME', 'A_NUMBER', 'B_NUMBER', 'RECORD_TYPE', 'DURATION', 'IMSI', 'IMEI', 'LAC', 'CI', 'TAC', 'ECI', 'PLMN', 'LOCATION_NAME', 'SITE_NAME', 'REGION', 'PROVINCE', 'AMPHUR', 'TUMBOL'];
  const rows = [head.join(',')];
  const t0 = Date.UTC(2026, 8, 1);
  for (let i = 0; i < 3600; i++) {
    const ts = t0 + i * 30 * 60_000;
    const dur = 20 + (i % 90);
    const peer = '0890001' + String(i % 200).padStart(3, '0');
    rows.push([new Date(ts).toISOString(), new Date(ts + dur * 1000).toISOString(), '0870000555', peer, i % 2 ? 'MOC' : 'MTC', dur, '520030000000555', '866000000555550', '0', '0', '12901', '150900555', '52003', 'Sim Point', 'จุดจำลองทดสอบ', 'NR', 'เชียงราย', 'แม่สาย', 'แม่สาย'].join(','));
  }
  await page.getByTestId('file-input').setInputFiles({ name: 'sim-0870000555.csv', mimeType: 'text/csv', buffer: Buffer.from(rows.join('\n')) });
  await openTab(page, 'ผังไทม์ไลน์');
  await page.getByRole('group', { name: 'ช่วงสำเร็จรูป' }).getByRole('button', { name: 'ทุกวันที่มีข้อมูล' }).click();
  // Opened afresh on the long period: the chart's very first drawing has all the dots.
  await openTab(page, 'ภาพรวม');
  await openTab(page, 'ผังไทม์ไลน์');
  await expect(page.locator('.sl-stage figure')).toContainText('01/07/2026 00:00 – 15/11/2026 00:00');
  await expect(page.locator('.lane-item').nth(3)).toContainText('0870000555');

  const chart = page.getByRole('img', { name: /^ผังไทม์ไลน์แบบแถว/ });
  await chart.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  const box = (await chart.boundingBox())!;
  // The column of lane names (the plot starts 200 px in), down to the time axis.
  const names = { x: box.x, y: box.y, width: 192, height: box.height - 70 };
  const plot = { x: box.x + 200, y: box.y, width: box.width - 220, height: box.height };
  // The plot's rows of the three sample targets (lanes 62 px tall, from 36 px down).
  const samples = { x: box.x + 202, y: box.y + 36, width: box.width - 222, height: 3 * 62 };
  const [namesBefore, plotBefore] = [await page.screenshot({ clip: names }), await page.screenshot({ clip: plot })];
  // Into the last weeks, step by step: July and August pass out of view on the way.
  await page.mouse.move(box.x + box.width - 30, box.y + 60);
  for (let k = 0; k < 10; k++) {
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(100);
  }
  await page.mouse.move(2, 2);
  await page.waitForTimeout(500);
  // Zoomed in (the plot changed), and the names are just as they were: no dots from before the window over them.
  expect(await pixelsApart(page, plotBefore, await page.screenshot({ clip: plot }))).toBeGreaterThan(100);
  expect(await pixelsApart(page, namesBefore, await page.screenshot({ clip: names }))).toBe(0);
  // The samples have no records this late: their rows show their lines only, nothing left behind
  // by an earlier step of the zoom.
  const dark = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const c = new OffscreenCanvas(img.width, img.height);
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let n = 0;
    for (let y = 0; y < img.height; y++) {
      if ([31, 93, 155].some((line) => Math.abs(y - line) <= 3)) continue;
      for (let x = 0; x < img.width; x++) {
        const i = (y * img.width + x) * 4;
        if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 170) n++;
      }
    }
    return n;
  }, (await page.screenshot({ clip: samples })).toString('base64'));
  expect(dark).toBe(0);
  await shot(page, 'swimlane-zoom-names');
  expect(errors).toEqual([]);
});

test('excel export downloads a workbook', async ({ page }) => {
  await page.goto(APP);
  await page.getByRole('button', { name: 'ลองด้วยข้อมูลตัวอย่าง (สมมติ)' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'ส่งออก Excel' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^CDR-analysis_.*\.xlsx$/);
});

// CDR_EXPECT_RECORDS=350,300,1262 checks each file's record count (same order).
test('real exports load and render every tab', async ({ page }) => {
  const files = process.env.CDR_REAL_FILES?.split(':').filter(Boolean) ?? [];
  test.skip(files.length === 0, 'set CDR_REAL_FILES to run');
  const errors = watchErrors(page);
  await page.goto(APP);
  await page.getByTestId('file-input').setInputFiles(files);
  const sidebar = page.getByRole('complementary', { name: 'ไฟล์และการตั้งค่า' });
  await expect(sidebar.locator('.ds-item')).toHaveCount(files.length, { timeout: 30_000 });
  const expected = process.env.CDR_EXPECT_RECORDS?.split(',').map(Number) ?? [];
  for (const [i, n] of expected.entries()) {
    await expect(sidebar.locator('.ds-item').nth(i)).toContainText(`${n.toLocaleString('en-US')} รายการ`);
  }
  for (const name of TABS) {
    await openTab(page, name);
    await shot(page, `real-${name}`);
  }

  // A backup of the real session restores the same records. The file stays
  // in Playwright's temporary download folder and goes with the browser.
  const password = 'local-check-only';
  await page.getByRole('button', { name: 'สำรอง/กู้ไฟล์' }).click();
  await page.getByRole('menuitem', { name: /สำรองไฟล์/ }).click();
  const dialog = page.getByRole('dialog', { name: 'สำรองไฟล์งาน' });
  await dialog.getByLabel('รหัสผ่าน', { exact: true }).fill(password);
  await dialog.getByLabel('ยืนยันรหัสผ่าน').fill(password);
  let started = Date.now();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'บันทึกไฟล์สำรอง' }).click();
  const backup = await (await download).path();
  console.log(`backup: ${statSync(backup).size.toLocaleString('en-US')} bytes, ${Date.now() - started} ms`);
  await page.reload();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'สำรอง/กู้ไฟล์' }).click();
  await page.getByRole('menuitem', { name: /กู้ไฟล์/ }).click();
  await (await chooser).setFiles(backup);
  const restore = page.getByRole('dialog', { name: 'กู้ไฟล์จากไฟล์สำรอง' });
  await restore.getByLabel('รหัสผ่านของไฟล์สำรอง').fill(password);
  started = Date.now();
  await restore.getByRole('button', { name: 'เปิดไฟล์' }).click();
  await restore.getByRole('button', { name: 'กู้ไฟล์', exact: true }).click({ timeout: 60_000 });
  await expect(sidebar.locator('.ds-item')).toHaveCount(files.length, { timeout: 30_000 });
  console.log(`restore: ${Date.now() - started} ms`);
  for (const [i, n] of expected.entries()) {
    await expect(sidebar.locator('.ds-item').nth(i)).toContainText(`${n.toLocaleString('en-US')} รายการ`);
  }
  expect(errors).toEqual([]);
});
