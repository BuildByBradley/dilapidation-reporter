import { expect, test } from '@playwright/test';
import { dbAll, isolate, openSample, screenOf, state, tap } from './helpers';

const byRef = async (page: import('@playwright/test').Page, ref: string) => (await dbAll(page, 'findings')).find((f) => f.reference === ref);

test('description suggestions: pick to link, edit changes all linked, make unique splits one off', async ({ page }) => {
  await openSample(page);
  await page.getByTestId('finding-row').filter({ hasText: 'L3-001' }).click();
  const editor = page.getByTestId('finding-editor');
  const desc = editor.getByRole('combobox', { name: 'Description', exact: true });
  await desc.fill('crack hairline');
  const list = editor.getByRole('listbox', { name: 'Wording already used' });
  await expect(list).toBeVisible();
  const opt = list.getByRole('option').filter({ hasText: 'Hairline diagonal crack' });
  await expect(opt).toContainText('G-001');
  await opt.click();
  await expect(desc).toHaveValue(/^Hairline diagonal crack approx/);
  await expect(editor.getByTestId('description-link')).toContainText('shared with 1 other finding (G-001)');
  await expect.poll(async () => (await byRef(page, 'L3-001'))?.descriptionLinkId).toBeTruthy();
  // no suggestions pop up while editing linked wording: typing edits the shared text
  await desc.press('End'); await desc.type(' Monitor.');
  await expect(list).toBeHidden();
  await expect.poll(async () => (await byRef(page, 'G-001'))?.description).toMatch(/ceiling\. Monitor\.$/);
  // a slightly different case: make this one unique, then change only it
  await editor.getByRole('button', { name: 'Make description unique' }).click();
  await expect(editor.getByTestId('description-link')).toHaveCount(0);
  await expect.poll(async () => (await byRef(page, 'L3-001'))?.descriptionLinkId).toBeFalsy();
  await desc.fill('Hairline crack to blockwork only.');
  await expect.poll(async () => (await byRef(page, 'L3-001'))?.description).toBe('Hairline crack to blockwork only.');
  expect((await byRef(page, 'G-001'))?.description).toMatch(/ceiling\. Monitor\.$/);
});

test('a new finding can reuse wording with the keyboard, and is saved linked to it', async ({ page }) => {
  await openSample(page);
  await isolate(page, 'Level 1');
  await page.getByRole('button', { name: 'Add pin' }).first().click();
  const fid = (await state(page)).floorId!;
  const p = await screenOf(page, fid, 0.3, 0.6);
  await tap(page, p.x, p.y);
  const panel = page.getByTestId('placement-panel');
  await panel.getByLabel('Title *').fill('Damp patch');
  await panel.getByLabel('Category *').selectOption({ index: 1 });
  const desc = panel.getByRole('combobox', { name: 'Description', exact: true });
  await desc.fill('tide');
  await expect(panel.getByRole('listbox', { name: 'Wording already used' }).getByRole('option')).toHaveCount(1);
  await desc.press('Enter');
  await expect(desc).toHaveValue('Tide-mark staining to plaster approx. 0.6 m above floor level.');
  await expect(panel.getByTestId('description-link')).toContainText('G-002');
  await page.getByRole('button', { name: 'Save finding' }).click();
  await expect(page.getByTestId('finding-editor')).toBeVisible();
  const all = await dbAll(page, 'findings');
  const made = all.find((f) => f.title === 'Damp patch'), g2 = all.find((f) => f.reference === 'G-002');
  expect(made.descriptionLinkId).toBeTruthy();
  expect(made.descriptionLinkId).toBe(g2.descriptionLinkId);
  // ordinary typing in a new finding never links
  expect(all.filter((f) => f.descriptionLinkId)).toHaveLength(2);
});

test('titles: suggestions while typing, picked title is linked, renaming one renames all, make unique splits one off', async ({ page }) => {
  await openSample(page);
  await isolate(page, 'Level 1');
  await page.getByRole('button', { name: 'Add pin' }).first().click();
  const fid = (await state(page)).floorId!;
  const p = await screenOf(page, fid, 0.3, 0.6);
  await tap(page, p.x, p.y);
  const panel = page.getByTestId('placement-panel');
  const title = panel.getByLabel('Title *');
  await title.fill('flak');
  const list = panel.getByRole('listbox', { name: 'Titles already used' });
  await list.getByRole('option').filter({ hasText: 'Flaking paint' }).click();
  await expect(title).toHaveValue('Flaking paint');
  await expect(panel.getByTestId('title-link')).toContainText('L2-002');
  await panel.getByLabel('Category *').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Save finding' }).click();
  const editor = page.getByTestId('finding-editor');
  await expect(editor.getByTestId('title-link')).toContainText('shared with 1 other finding (L2-002)');
  const t = editor.getByRole('combobox', { name: 'Title', exact: true });
  await t.press('End'); await t.type(' to wall');
  await expect.poll(async () => (await byRef(page, 'L2-002'))?.title).toBe('Flaking paint to wall');
  await expect(page.getByTestId('finding-row').filter({ hasText: 'L2-002' })).toContainText('Flaking paint to wall');
  await editor.getByRole('button', { name: 'Make title unique' }).click();
  await expect(editor.getByTestId('title-link')).toHaveCount(0);
  await t.fill('Flaking paint to ceiling');
  await expect.poll(async () => (await dbAll(page, 'findings')).some((f) => f.title === 'Flaking paint to ceiling')).toBe(true);
  expect((await byRef(page, 'L2-002'))?.title).toBe('Flaking paint to wall');
});

test('defect type: tick Incomplete / Latent defect (either or both) and they show in the report header and CSV', async ({ page }) => {
  await openSample(page);
  await page.getByTestId('finding-row').filter({ hasText: 'G-001' }).click();
  const editor = page.getByTestId('finding-editor');
  await editor.getByRole('checkbox', { name: 'Incomplete' }).check();
  await editor.getByRole('checkbox', { name: 'Latent defect' }).check();
  await expect.poll(async () => { const f = await byRef(page, 'G-001'); return [f?.incomplete, f?.latentDefect]; }).toEqual([true, true]);
  await page.getByTestId('finding-row').filter({ hasText: 'G-002' }).click();
  await editor.getByRole('checkbox', { name: 'Latent defect' }).check();
  await expect.poll(async () => (await byRef(page, 'G-002'))?.latentDefect).toBe(true);
  await expect(page.getByTestId('finding-row').filter({ hasText: 'G-001' })).toContainText('Incomplete · Latent defect');
  // unticking works too
  await page.getByTestId('finding-row').filter({ hasText: 'G-001' }).click();
  await editor.getByRole('checkbox', { name: 'Incomplete' }).uncheck();
  await editor.getByRole('checkbox', { name: 'Incomplete' }).check();
  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await page.getByRole('button', { name: 'Open report' }).click();
  await expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  const block = (ref: string) => page.getByTestId('report-finding').filter({ has: page.locator('.f-ref', { hasText: ref }) });
  await expect(block('G-001').getByTestId('defect-tags')).toHaveText(/Incomplete\s*Latent defect/);
  await expect(block('G-002').getByTestId('defect-tags')).toHaveText('Latent defect');
  await expect(block('L1-001').getByTestId('defect-tags')).toHaveCount(0);
  // inside the header, under the category / floor labels
  const head = await block('G-001').locator('.f-head').boundingBox(), tags = await block('G-001').getByTestId('defect-tags').boundingBox();
  const labels = await block('G-001').locator('.f-head .f-labels').first().boundingBox();
  expect(tags!.y).toBeGreaterThan(labels!.y + labels!.height - 1);
  expect(tags!.y + tags!.height).toBeLessThanOrEqual(head!.y + head!.height);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export findings CSV' }).click()]);
  const csv = (await import('node:fs')).readFileSync((await dl.path())!, 'utf8').split('\r\n');
  expect(csv.find((l) => l.startsWith('G-001'))).toMatch(/,yes,yes,outstanding,$/);
  expect(csv.find((l) => l.startsWith('G-002'))).toMatch(/,no,yes,outstanding,$/);
  expect(csv.find((l) => l.startsWith('L1-001'))).toMatch(/,no,no,outstanding,$/);
});

test('photo viewer: previous / next buttons and arrow keys step through the finding\'s photos', async ({ page }) => {
  await openSample(page);
  await page.getByTestId('finding-row').filter({ hasText: 'G-001' }).click();
  const editor = page.getByTestId('finding-editor');
  const captions = await editor.getByTestId('photo-item').locator('input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  expect(captions.length).toBe(2);
  await editor.getByRole('button', { name: 'Open photo 1 full size' }).click();
  const dlg = page.getByRole('dialog', { name: 'Photo 1 of 2' });
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('.lightbox-img')).toHaveAttribute('alt', captions[0]);
  await dlg.getByRole('button', { name: 'Next photo' }).click();
  const dlg2 = page.getByRole('dialog', { name: 'Photo 2 of 2' });
  await expect(dlg2.locator('.lightbox-img')).toHaveAttribute('alt', captions[1]);
  await dlg2.getByRole('button', { name: 'Next photo' }).click(); // wraps round
  await expect(page.getByRole('dialog', { name: 'Photo 1 of 2' })).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('dialog', { name: 'Photo 2 of 2' }).locator('.lightbox-img')).toHaveAttribute('alt', captions[1]);
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('dialog', { name: 'Photo 1 of 2' })).toBeVisible();
  await page.keyboard.press('Escape');
  // a finding with one photo shows no arrows
  await page.getByTestId('finding-row').filter({ hasText: 'G-002' }).click();
  await editor.getByRole('button', { name: 'Open photo 1 full size' }).click();
  await expect(page.getByRole('dialog', { name: 'Photo' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next photo' })).toHaveCount(0);
});

test('mark items completed; filter the list; report and CSV for outstanding or completed items only', async ({ page }) => {
  await openSample(page);
  const all = await dbAll(page, 'findings');
  await page.getByTestId('finding-row').filter({ hasText: 'G-001' }).click();
  const editor = page.getByTestId('finding-editor');
  await editor.getByRole('checkbox', { name: /Completed/ }).check();
  await expect(editor.locator('.done-tick')).toContainText('marked');
  await expect.poll(async () => (await byRef(page, 'G-001'))?.completed).toBe(true);
  await expect(page.getByTestId('finding-row').filter({ hasText: 'G-001' })).toContainText('✓ Completed');
  await page.getByLabel('Filter by status').selectOption('completed');
  await expect(page.getByTestId('finding-row')).toHaveCount(1);
  await page.getByLabel('Filter by status').selectOption('outstanding');
  await expect(page.getByTestId('finding-row')).toHaveCount(all.length - 1);
  await page.getByLabel('Filter by status').selectOption('');

  await page.getByRole('button', { name: 'Report', exact: true }).click();

  await page.getByRole('button', { name: 'Open report' }).click();
  const ready = () => expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  await ready();
  await expect(page.getByTestId('report-finding')).toHaveCount(all.length);
  await expect(page.getByTestId('completed-tag')).toHaveCount(1);
  await expect(page.getByTestId('report-scope')).toHaveCount(0);

  await page.getByLabel('Items to include').selectOption('outstanding');
  await ready();
  await expect(page.getByTestId('report-finding')).toHaveCount(all.length - 1);
  await expect(page.getByTestId('report-scope')).toContainText('Outstanding items only');
  expect(await page.getByTestId('report').innerText()).not.toContain('G-001');
  await expect(page.locator('.summary-grid table').first().locator('tr.total')).toContainText(String(all.length - 1));
  let [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export findings CSV' }).click()]);
  expect(dl.suggestedFilename()).toMatch(/-findings-outstanding\.csv$/);
  let rows = (await import('node:fs')).readFileSync((await dl.path())!, 'utf8').trim().split('\r\n');
  expect(rows).toHaveLength(all.length); // header + outstanding rows
  expect(rows.slice(1).every((r) => /,outstanding,$/.test(r))).toBe(true);

  await page.getByLabel('Items to include').selectOption('completed');
  await ready();
  await expect(page.getByTestId('report-finding')).toHaveCount(1);
  await expect(page.getByTestId('completed-tag')).toContainText('Completed');
  [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export findings CSV' }).click()]);
  expect(dl.suggestedFilename()).toMatch(/-findings-completed\.csv$/);
  rows = (await import('node:fs')).readFileSync((await dl.path())!, 'utf8').trim().split('\r\n');
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatch(/^G-001,.*,completed,\d{4}-\d{2}-\d{2}$/);
});

test('rename a project by clicking its name; Esc cancels; a blank name keeps the old one; the details dialog saves on Enter', async ({ page }) => {
  await openSample(page);
  const nameBtn = () => page.getByRole('button', { name: /^Rename project / });
  await nameBtn().click();
  const box = page.getByRole('textbox', { name: 'Project name' });
  await box.fill('South Building (doors)');
  await box.press('Enter');
  await expect(nameBtn()).toHaveText(/South Building \(doors\)/);
  await expect.poll(async () => (await dbAll(page, 'projects'))[0].name).toBe('South Building (doors)');
  await nameBtn().click();
  await page.getByRole('textbox', { name: 'Project name' }).fill('Should not stick');
  await page.getByRole('textbox', { name: 'Project name' }).press('Escape');
  await expect(nameBtn()).toHaveText(/South Building \(doors\)/);
  await nameBtn().click();
  await page.getByRole('textbox', { name: 'Project name' }).fill('   ');
  await page.getByRole('textbox', { name: 'Project name' }).press('Enter');
  await expect(nameBtn()).toHaveText(/South Building \(doors\)/);
  // Project details: Enter saves; Save is disabled for a blank name
  await page.getByRole('button', { name: 'Project ▾' }).click();
  await page.getByRole('menuitem', { name: 'Project details' }).click();
  const dlg = page.getByRole('dialog', { name: 'Project details' });
  await dlg.getByLabel('Project name').fill('');
  await expect(dlg.getByRole('button', { name: 'Save' })).toBeDisabled();
  await dlg.getByLabel('Project name').fill('South Building – fire doors');
  await dlg.getByLabel('Project name').press('Enter');
  await expect(dlg).toBeHidden();
  await expect(nameBtn()).toHaveText(/South Building – fire doors/);
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(page.getByText('South Building – fire doors')).toBeVisible();
});

test('‹ › in the finding panel step through the findings list in its order, following its filters', async ({ page }) => {
  await openSample(page);
  const all = await dbAll(page, 'findings');
  const editor = page.getByTestId('finding-editor');
  const order = await page.getByTestId('finding-row').locator('strong').allTextContents();
  await page.getByTestId('finding-row').first().click();
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText(order[0]);
  await expect(editor.getByTestId('finding-position')).toHaveText(`1 / ${all.length}`);
  await expect(editor.getByRole('button', { name: 'Previous finding' })).toBeDisabled();
  // an edit is saved when moving on
  await editor.getByLabel('Location notes').fill('Checked on re-inspection');
  await editor.getByRole('button', { name: 'Next finding' }).click();
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText(order[1]);
  await expect(editor.getByTestId('finding-position')).toHaveText(`2 / ${all.length}`);
  await expect.poll(async () => (await byRef(page, order[0]))?.locationNotes).toBe('Checked on re-inspection');
  await editor.getByRole('button', { name: 'Next finding' }).click();
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText(order[2]); // crosses to the next floor
  await editor.getByRole('button', { name: 'Previous finding' }).click();
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText(order[1]);
  // with the list filtered, ‹ › only visit what is listed
  await page.getByLabel('Filter by floor').selectOption({ label: 'Level 1' });
  await page.getByTestId('finding-row').first().click();
  await expect(editor.getByTestId('finding-position')).toHaveText('1 / 2');
  await editor.getByRole('button', { name: 'Next finding' }).click();
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText('L1-002');
  await expect(editor.getByRole('button', { name: 'Next finding' })).toBeDisabled();
});

test('‹ › keep the finding panel at the top: the next finding is shown from its heading, not scrolled down to the list', async ({ page }) => {
  await openSample(page);
  await page.getByTestId('finding-row').first().click();
  const panel = page.locator('.ws-right-scroll');
  const editor = page.getByTestId('finding-editor');
  const heading = editor.getByRole('heading', { level: 2 });
  const before = await heading.textContent();
  // stepping from the top stays at the top
  await editor.getByRole('button', { name: 'Next finding' }).click();
  await expect(heading).not.toHaveText(before!);
  await page.waitForTimeout(300);
  expect(await panel.evaluate((el) => el.scrollTop)).toBe(0);
  // even when scrolled down to the photos first
  await panel.evaluate((el) => el.scrollTo({ top: 400 }));
  await editor.getByRole('button', { name: 'Next finding' }).isVisible();
  await page.evaluate(() => (document.querySelector('[aria-label="Next finding"]') as HTMLButtonElement).click());
  await page.waitForTimeout(300);
  expect(await panel.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(heading).toBeInViewport();
});

test('Report asks which report: Incomplete, Latent defect, either or both, plus status; report, cover and CSV follow', async ({ page }) => {
  await openSample(page);
  const all = await dbAll(page, 'findings');
  const editor = page.getByTestId('finding-editor');
  const mark = async (ref: string, labels: string[]) => {
    await page.getByTestId('finding-row').filter({ hasText: ref }).click();
    for (const l of labels) await editor.getByRole('checkbox', { name: l }).check();
  };
  await mark('G-001', ['Incomplete']);
  await mark('G-002', ['Latent defect']);
  await mark('L1-001', ['Incomplete', 'Latent defect']);
  await editor.getByRole('checkbox', { name: /Completed/ }).check(); // L1-001 is also completed
  await expect.poll(async () => (await byRef(page, 'L1-001'))?.completed).toBe(true);

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'Which report?' });
  await expect(dlg.getByTestId('report-choice-count')).toContainText(`${all.length} findings`);
  await dlg.getByRole('checkbox', { name: /Incomplete report/ }).check();
  await expect(dlg.getByTestId('report-choice-count')).toContainText('2 findings');
  await dlg.getByRole('button', { name: 'Open report' }).click();
  await expect(page).toHaveURL(/\/report\?types=incomplete$/);
  await expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  await expect(page.getByTestId('report-finding')).toHaveCount(2);
  await expect(page.getByTestId('report-coverage')).toHaveText('Incomplete items');
  let [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export findings CSV' }).click()]);
  expect(dl.suggestedFilename()).toMatch(/-findings-incomplete\.csv$/);

  // both ticked: anything incomplete or latent; change it on the report page itself
  await page.getByRole('group', { name: 'Defect types to include' }).getByRole('checkbox', { name: 'Latent defect' }).check();
  await expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  await expect(page.getByTestId('report-finding')).toHaveCount(3);
  await expect(page.getByTestId('report-coverage')).toHaveText('Incomplete items and latent defects');
  await expect(page).toHaveURL(/types=incomplete,latentDefect/);
  // outstanding only: the completed L1-001 drops out
  await page.getByLabel('Items to include').selectOption('outstanding');
  await expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  await expect(page.getByTestId('report-finding')).toHaveCount(2);
  await expect(page.getByTestId('report-scope')).toContainText('Incomplete items and latent defects · Outstanding items only');
  [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export findings CSV' }).click()]);
  expect(dl.suggestedFilename()).toMatch(/-findings-incomplete-latent-defects-outstanding\.csv$/);
  const rows = (await import('node:fs')).readFileSync((await dl.path())!, 'utf8').trim().split('\r\n');
  expect(rows.slice(1).map((r) => r.split(',')[0]).sort()).toEqual(['G-001', 'G-002']);
  // a refresh keeps the same report
  await page.reload();
  await expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  await expect(page.getByTestId('report-finding')).toHaveCount(2);
  // and the window remembers the last choice
  await page.getByRole('button', { name: /Back to inspection/ }).click();
  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Which report?' }).getByRole('checkbox', { name: /Latent defect report/ })).toBeChecked();
});

test('a photo left as a broken link: the report names the defect, Go to it, remove the link; the finding panel marks it', async ({ page }) => {
  await openSample(page);
  const photos = await dbAll(page, 'photos');
  const g1 = await byRef(page, 'G-001');
  const victim = photos.filter((p) => p.findingId === g1.id).sort((a, b) => a.order - b.order)[0];
  // simulate the old sync bug: the photo's file record is gone, the photo row is still there
  await page.evaluate(async (assetId) => {
    const open = indexedDB.open('dilapidation-inspector');
    const db: IDBDatabase = await new Promise((res, rej) => { open.onsuccess = () => res(open.result); open.onerror = () => rej(open.error); });
    const tx = db.transaction('assets', 'readwrite'); tx.objectStore('assets').delete(assetId);
    await new Promise<void>((res) => { tx.oncomplete = () => res(); }); db.close();
  }, victim.assetId);
  await page.reload();
  // the finding panel shows it as broken
  await page.getByTestId('finding-row').filter({ hasText: 'G-001' }).click();
  await expect(page.getByTestId('finding-editor').getByRole('img', { name: /photo deleted/ })).toHaveCount(1);

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await page.getByRole('button', { name: 'Open report' }).click();
  const banner = page.getByTestId('report-failures');
  await expect(banner).toContainText('G-001 “Diagonal crack above lobby door” · Photo 1');
  await expect(banner).toContainText('this photo was deleted');
  await banner.getByRole('button', { name: 'Go to it' }).click();
  await expect(page.locator(`[data-image-key="photo-${victim.id}"]`)).toBeInViewport();
  await expect(page.locator(`[data-image-key="photo-${victim.id}"] .report-img-placeholder.failed`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Print / Save as PDF' })).toBeDisabled();
  await banner.getByRole('button', { name: /Remove the broken photo link/ }).click();
  await expect(page.getByTestId('report-status')).toContainText('Ready to print', { timeout: 60_000 });
  await expect(page.getByTestId('report-failures')).toHaveCount(0);
  await expect(page.locator('.report-photo')).toHaveCount(photos.length - 1);
  expect((await dbAll(page, 'photos')).some((p) => p.id === victim.id)).toBe(false);
});
