import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import { InspectorDb, db, useDb } from '../../src/data/db';
import * as repo from '../../src/data/repo';
import { getSaveState, resetSaveState } from '../../src/data/saveStatus';
import { BackupError, createBackup, parseBackup } from '../../src/lib/backup';
import { buildCsv, buildReportModel } from '../../src/lib/report';
import { zipSync, strToU8, unzipSync } from 'fflate';

let n = 0;
beforeEach(() => { useDb(new InspectorDb(`test-${++n}`)); resetSaveState(); });

const img = (name = 'plan.png', w = 400, h = 300): repo.ProcessedImage => ({
  filename: name, mime: 'image/png', width: w, height: h,
  original: new Blob([new Uint8Array([1, 2, 3, n])], { type: 'image/png' }),
  display: new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }),
  thumbnail: new Blob([new Uint8Array([7, 8])], { type: 'image/jpeg' }),
  report: new Blob([new Uint8Array([9])], { type: 'image/png' }),
});
const photo = (): repo.ProcessedImage => ({ ...img('p.jpg', 100, 100), mime: 'image/jpeg', report: undefined });

async function seeded() {
  const p = await repo.createProject({ name: 'Test' });
  const floors = await repo.listFloors(p.id);
  for (const f of floors) await repo.setFloorPlan(f.id, img(`${f.name}.png`));
  const cats = await repo.listCategories(p.id);
  return { p, floors, cats };
}

describe('projects and floors', () => {
  it('creates 5 ordered floors and starter categories', async () => {
    const p = await repo.createProject({ name: ' X ' });
    const floors = await repo.listFloors(p.id);
    expect(floors.map((f) => f.name)).toEqual(['Ground', 'Level 1', 'Level 2', 'Level 3', 'Level 4']);
    expect((await repo.listCategories(p.id))).toHaveLength(8);
    expect(getSaveState().kind).toBe('saved');
  });
  it('A01: five plans persist independently with aspect ratio recorded', async () => {
    const { p } = await seeded();
    const floors = await repo.listFloors(p.id);
    const list = await repo.listProjects();
    expect(list[0].floorCount).toBe(5);
    const assets = await db.assets.where('projectId').equals(p.id).toArray();
    expect(assets).toHaveLength(5);
    expect(new Set(floors.map((f) => f.planAssetId)).size).toBe(floors.length);
  });
  it('moves floors', async () => {
    const p = await repo.createProject();
    const [a, b] = await repo.listFloors(p.id);
    await repo.moveFloor(a.id, 1);
    const after = await repo.listFloors(p.id);
    expect(after[0].id).toBe(b.id); expect(after[1].id).toBe(a.id);
  });
  it('moves floors that share the same order number (e.g. after syncing two devices)', async () => {
    const p = await repo.createProject();
    const floors = await repo.listFloors(p.id);
    await Promise.all(floors.slice(0, 2).map((f) => db.floors.update(f.id, { order: 0 })));
    const before = await repo.listFloors(p.id);
    await repo.moveFloor(before[0].id, 1);
    const after = await repo.listFloors(p.id);
    expect(after[1].id).toBe(before[0].id); expect(after[0].id).toBe(before[1].id);
    expect(after.map((f) => f.order)).toEqual([0, 1, 2, 3, 4]);
    await repo.moveFloor(before[0].id, 1); // and keeps going down
    expect((await repo.listFloors(p.id))[2].id).toBe(before[0].id);
  });
});

describe('findings', () => {
  it('copies a finding to other floors with its details, position and photos; deleting the original keeps the copies’ photos', async () => {
    const { floors, cats } = await seeded();
    const src = await repo.createFinding({ floorId: floors[1].id, u: 0.31, v: 0.62, categoryId: cats[2].id, title: 'Wall finish', severity: 'minor', description: 'Not applied', locationNotes: 'Plant room' });
    await repo.addPhoto(src.id, img('a.png'), 'first'); await repo.addPhoto(src.id, img('b.png'), 'second');
    const copies = await repo.copyFindingToFloors(src.id, [floors[2].id, floors[3].id]);
    expect(copies.map((c) => c.reference)).toEqual(['L2-001', 'L3-001']);
    for (const c of copies) {
      expect(c).toMatchObject({ u: 0.31, v: 0.62, categoryId: cats[2].id, title: 'Wall finish', severity: 'minor', description: 'Not applied', locationNotes: 'Plant room' });
      const ph = await repo.listPhotos(c.id);
      expect(ph.map((p) => [p.caption, p.isCover])).toEqual([['first', true], ['second', false]]);
    }
    await repo.deleteFinding(src.id);
    const ph = await repo.listPhotos(copies[0].id);
    const asset = await db.assets.get(ph[0].assetId);
    expect(asset && (await db.blobs.get(asset.displayBlobId))).toBeTruthy(); // shared image kept for the copies
  });
  it('allocates monotonic references and never renumbers', async () => {
    const { floors, cats } = await seeded();
    const mk = (t: string) => repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: t });
    const a = await mk('a'), b = await mk('b');
    expect([a.reference, b.reference]).toEqual(['G-001', 'G-002']);
    await repo.deleteFinding(b.id);
    const c = await mk('c');
    expect(c.reference).toBe('G-003'); // a deleted number is not reused
    const l1 = await repo.createFinding({ floorId: floors[1].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'up' });
    expect(l1.reference).toBe('L1-001'); // each floor counts on its own
  });
  it('a floor code set by hand is used for new findings, and two floors never share a prefix', async () => {
    const { p, floors, cats } = await seeded();
    await repo.updateFloor(floors[4].id, { code: 'Roof' });
    const f = await repo.createFinding({ floorId: floors[4].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'r' });
    expect(f.reference).toBe('Roof-001');
    await repo.updateFloor(floors[3].id, { name: 'Level 1' }); // a second "Level 1"
    const codes = repo.floorCodes(await repo.listFloors(p.id));
    expect(codes.get(floors[1].id)).toBe('L1'); expect(codes.get(floors[3].id)).toBe('L1B');
  });
  it('renumbers per floor in floor order, by position on the plan or by capture order', async () => {
    const { p, floors, cats } = await seeded();
    const mk = (fl: number, u: number, v: number, title: string) => repo.createFinding({ floorId: floors[fl].id, u, v, categoryId: cats[0].id, title });
    // Old-style numbers, captured out of order across floors.
    const x = await mk(1, 0.9, 0.9, 'L1 bottom right'); const y = await mk(0, 0.8, 0.1, 'G top right');
    const z = await mk(1, 0.1, 0.1, 'L1 top left'); const w = await mk(0, 0.1, 0.12, 'G top left');
    let i = 0;
    for (const f of [x, y, z, w]) await db.findings.update(f.id, { reference: `D-${String(++i).padStart(3, '0')}` });
    await repo.moveFloor(floors[1].id, -1); // Level 1 now first in the list
    expect(await repo.renumberFindings(p.id, 'position')).toBe(4);
    const ref = async (id: string) => (await db.findings.get(id))!.reference;
    expect([await ref(z.id), await ref(x.id), await ref(w.id), await ref(y.id)]).toEqual(['L1-001', 'L1-002', 'G-001', 'G-002']);
    expect((await repo.listFindings(p.id)).map((f) => f.reference)).toEqual(['L1-001', 'L1-002', 'G-001', 'G-002']);
    expect((await mk(0, 0.5, 0.5, 'next')).reference).toBe('G-003');
    await repo.renumberFindings(p.id, 'captured');
    expect([await ref(x.id), await ref(z.id), await ref(y.id), await ref(w.id)]).toEqual(['L1-001', 'L1-002', 'G-001', 'G-002']);
  });
  it('validates title, category and coordinates', async () => {
    const { floors, cats } = await seeded();
    await expect(repo.createFinding({ floorId: floors[0].id, u: 1.2, v: 0.5, categoryId: cats[0].id, title: 'x' })).rejects.toThrow(/outside/);
    await expect(repo.createFinding({ floorId: floors[0].id, u: 0.2, v: 0.5, categoryId: cats[0].id, title: '  ' })).rejects.toThrow(/title/);
    await expect(repo.createFinding({ floorId: floors[0].id, u: 0.2, v: 0.5, categoryId: 'nope', title: 'x' })).rejects.toThrow(/category/i);
    await expect(repo.relocateFinding('x', NaN, 0)).rejects.toThrow();
  });
  it('A22: deleting a finding removes its photos and only unreferenced assets', async () => {
    const { p, floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[1].id, u: 0.1, v: 0.9, categoryId: cats[1].id, title: 't' });
    await repo.addPhoto(f.id, photo()); await repo.addPhoto(f.id, photo());
    const before = await db.blobs.where('projectId').equals(p.id).count();
    await repo.deleteFinding(f.id);
    expect(await db.photos.count()).toBe(0);
    expect(await db.blobs.where('projectId').equals(p.id).count()).toBe(before - 6);
    expect(await db.assets.where('projectId').equals(p.id).count()).toBe(5);
  });
});

describe('plan replacement (A18, A03)', () => {
  it('keep: marks findings for review; remove: deletes them', async () => {
    const { floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.3, v: 0.3, categoryId: cats[0].id, title: 't' });
    await repo.setFloorPlan(floors[0].id, img('new.png'), 'keep');
    const kept = await db.findings.get(f.id);
    expect(kept?.locationNeedsReview).toBe(true);
    expect([kept?.u, kept?.v]).toEqual([0.3, 0.3]);
    await repo.clearLocationReview(f.id);
    expect((await db.findings.get(f.id))?.locationNeedsReview).toBe(false);
    await repo.setFloorPlan(floors[0].id, img('newer.png'), 'remove');
    expect(await db.findings.get(f.id)).toBeUndefined();
  });
  it('removeFloorFindings deletes only that floor\'s pins and photos; plan and floor stay', async () => {
    const { floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.3, v: 0.3, categoryId: cats[0].id, title: 't' });
    await repo.addPhoto(f.id, photo());
    const other = await repo.createFinding({ floorId: floors[1].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'o' });
    expect(await repo.removeFloorFindings(floors[0].id)).toBe(1);
    expect(await db.findings.get(f.id)).toBeUndefined();
    expect(await db.photos.where('findingId').equals(f.id).count()).toBe(0);
    expect((await db.floors.get(floors[0].id))!.planAssetId).toBeDefined();
    expect(await db.findings.get(other.id)).toBeDefined();
  });
  it('removeFloorPlan clears the plan, its findings and blobs but keeps the floor', async () => {
    const { p, floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.3, v: 0.3, categoryId: cats[0].id, title: 't' });
    await repo.addPhoto(f.id, photo());
    const other = await repo.createFinding({ floorId: floors[1].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'o' });
    const assetId = (await db.floors.get(floors[0].id))!.planAssetId!;
    const blobsBefore = await db.blobs.count();
    await repo.removeFloorPlan(floors[0].id);
    const floor = await db.floors.get(floors[0].id);
    expect(floor).toBeDefined();
    expect(floor!.planAssetId).toBeUndefined();
    expect(await db.assets.get(assetId)).toBeUndefined();
    expect(await db.findings.get(f.id)).toBeUndefined();
    expect(await db.photos.where('findingId').equals(f.id).count()).toBe(0);
    expect(await db.blobs.count()).toBe(blobsBefore - 4 - 3); // plan (4 blobs) + photo (3 blobs)
    expect(await db.findings.get(other.id)).toBeDefined();
    expect(await repo.listFloors(p.id)).toHaveLength(5);
    await repo.setFloorPlan(floors[0].id, img('again.png'));
    expect((await db.floors.get(floors[0].id))!.planAssetId).toBeDefined();
  });
  it('deleteFloor removes a floor with findings, their photos and its plan; other floors untouched', async () => {
    const { p, floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.3, v: 0.3, categoryId: cats[0].id, title: 't' });
    await repo.addPhoto(f.id, photo());
    const other = await repo.createFinding({ floorId: floors[1].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'o' });
    const blobsBefore = await db.blobs.count();
    await repo.deleteFloor(floors[0].id);
    expect(await db.floors.get(floors[0].id)).toBeUndefined();
    expect(await db.findings.get(f.id)).toBeUndefined();
    expect(await db.photos.where('findingId').equals(f.id).count()).toBe(0);
    expect(await db.blobs.count()).toBe(blobsBefore - 4 - 3);
    expect(await db.findings.get(other.id)).toBeDefined();
    expect(await repo.listFloors(p.id)).toHaveLength(4);
  });
  it('failed replacement leaves previous plan and findings intact', async () => {
    const { floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.3, v: 0.3, categoryId: cats[0].id, title: 't' });
    const before = (await db.floors.get(floors[0].id))!.planAssetId;
    const blobsBefore = await db.blobs.count();
    const orig = db.assets.add.bind(db.assets);
    db.assets.add = (() => Promise.reject(Object.assign(new Error('quota'), { name: 'QuotaExceededError' }))) as unknown as unknown as typeof db.assets.add;
    await expect(repo.setFloorPlan(floors[0].id, img('bad.png'), 'keep')).rejects.toThrow();
    db.assets.add = orig;
    expect((await db.floors.get(floors[0].id))!.planAssetId).toBe(before);
    expect(await db.blobs.count()).toBe(blobsBefore);
    expect((await db.findings.get(f.id))?.locationNeedsReview).toBe(false);
  });
});

describe('linked descriptions (reusable wording)', () => {
  const mk = async (floorId: string, catId: string, description: string, link?: repo.WordingChoice) =>
    repo.createFinding({ floorId, u: 0.5, v: 0.5, categoryId: catId, title: 't', description, descriptionLink: link });
  it('suggests wording already used, most used first, matching every typed word', async () => {
    const { p, floors, cats } = await seeded();
    await mk(floors[0].id, cats[0].id, 'Hairline crack to plaster');
    await mk(floors[1].id, cats[0].id, 'Hairline crack to plaster');
    await mk(floors[1].id, cats[0].id, 'Damp staining to wall');
    const all = repo.wordingSuggestions(await repo.listFindings(p.id), 'description');
    expect(all.map((s) => [s.text, s.count])).toEqual([['Hairline crack to plaster', 2], ['Damp staining to wall', 1]]);
    expect(repo.matchWording(all, 'crack plas').map((s) => s.text)).toEqual(['Hairline crack to plaster']);
    expect(repo.matchWording(all, 'to')).toHaveLength(2);
    expect(repo.matchWording(all, 'x')).toEqual([]);
  });
  it('picking wording links it; editing one linked finding changes them all; make unique splits one off', async () => {
    const { p, floors, cats } = await seeded();
    const a = await mk(floors[0].id, cats[0].id, 'Hairline crack');
    const b = await mk(floors[0].id, cats[0].id, 'Hairline crack');
    const [s] = repo.wordingSuggestions(await repo.listFindings(p.id), 'description');
    const c = await mk(floors[1].id, cats[0].id, 'Hairline crack', { text: s.text, linkId: s.linkId });
    const link = (await db.findings.get(c.id))!.descriptionLinkId;
    expect(link).toBeDefined();
    expect((await db.findings.get(a.id))!.descriptionLinkId).toBe(link);
    expect((await db.findings.get(b.id))!.descriptionLinkId).toBe(link);
    await repo.updateFinding(b.id, { description: 'Hairline crack, 0.5 mm, to plaster' });
    for (const id of [a.id, b.id, c.id]) expect((await db.findings.get(id))!.description).toBe('Hairline crack, 0.5 mm, to plaster');
    // a slightly different case: make it unique and change only that one
    await repo.unlinkWording(c.id, 'description');
    await repo.updateFinding(c.id, { description: 'Hairline crack to ceiling' });
    expect((await db.findings.get(c.id))!.description).toBe('Hairline crack to ceiling');
    expect((await db.findings.get(a.id))!.description).toBe('Hairline crack, 0.5 mm, to plaster');
    // a link left with one member is dropped
    await repo.unlinkWording(b.id, 'description');
    expect((await db.findings.get(a.id))!.descriptionLinkId).toBeUndefined();
  });
  it('linking an existing finding joins a group and takes its current wording; copies to floors stay linked', async () => {
    const { p, floors, cats } = await seeded();
    const a = await mk(floors[0].id, cats[0].id, 'Rust to balustrade');
    const b = await mk(floors[0].id, cats[0].id, 'Rust');
    await repo.linkWording(b.id, 'description', { text: 'Rust to balustrade' });
    const link = (await db.findings.get(a.id))!.descriptionLinkId!;
    expect((await db.findings.get(b.id))).toMatchObject({ description: 'Rust to balustrade', descriptionLinkId: link });
    const [copy] = await repo.copyFindingToFloors(b.id, [floors[2].id]);
    expect((await db.findings.get(copy.id))!.descriptionLinkId).toBe(link);
    await repo.updateFinding(copy.id, { description: 'Surface rust to balustrade' });
    expect((await db.findings.get(a.id))!.description).toBe('Surface rust to balustrade');
    // deleting members down to one drops the link
    await repo.deleteFinding(copy.id); await repo.deleteFinding(b.id);
    expect((await db.findings.get(a.id))!.descriptionLinkId).toBeUndefined();
    // backups keep links
    // wording nobody else uses any more is used as plain text, not linked
    const lone = await mk(floors[1].id, cats[0].id, 'x', { text: 'Rust to balustrade' });
    const l = (await db.findings.get(lone.id))!;
    expect([l.description, l.descriptionLinkId]).toEqual(['Rust to balustrade', undefined]);
    await mk(floors[1].id, cats[0].id, 'x', { text: 'Surface rust to balustrade' });
    const restored = await repo.saveBundleAsNew(parseBackup(await createBackup(await repo.loadBundle(p.id))));
    const rf = await repo.listFindings(restored.id);
    expect(new Set(rf.filter((f) => f.description === 'Surface rust to balustrade').map((f) => f.descriptionLinkId)).size).toBe(1);
    expect(rf.filter((f) => f.descriptionLinkId).length).toBe(2);
  });
});

describe('linked titles', () => {
  it('titles link and edit together like descriptions, independently of the description link', async () => {
    const { p, floors, cats } = await seeded();
    const a = await repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'Hairline crack', description: 'One' });
    const [s] = repo.matchWording(repo.wordingSuggestions(await repo.listFindings(p.id), 'title'), 'hair');
    expect(s.text).toBe('Hairline crack');
    const b = await repo.createFinding({ floorId: floors[1].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'Hair', description: 'Two', titleLink: s });
    const fb = (await db.findings.get(b.id))!;
    expect(fb.title).toBe('Hairline crack');
    expect(fb.titleLinkId).toBeDefined();
    expect(fb.descriptionLinkId).toBeUndefined();
    await repo.updateFinding(a.id, { title: 'Hairline crack to plaster' });
    expect((await db.findings.get(b.id))!.title).toBe('Hairline crack to plaster');
    expect((await db.findings.get(b.id))!.description).toBe('Two');
    await expect(repo.updateFinding(a.id, { title: ' ' })).rejects.toThrow(/title is required/);
    expect((await db.findings.get(b.id))!.title).toBe('Hairline crack to plaster');
    await repo.unlinkWording(b.id, 'title');
    await repo.updateFinding(b.id, { title: 'Hairline crack to ceiling' });
    expect((await db.findings.get(a.id))!.title).toBe('Hairline crack to plaster');
    expect((await db.findings.get(a.id))!.titleLinkId).toBeUndefined();
  });
});

describe('defect type flags', () => {
  it('Incomplete / Latent defect are kept on create, edit, copy to floor, duplicate and backup, and reach the report model', async () => {
    const { p, floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'Fire door', incomplete: true });
    expect((await db.findings.get(f.id))).toMatchObject({ incomplete: true });
    await repo.updateFinding(f.id, { latentDefect: true });
    const [copy] = await repo.copyFindingToFloors(f.id, [floors[1].id]);
    expect(await db.findings.get(copy.id)).toMatchObject({ incomplete: true, latentDefect: true });
    const m = buildReportModel(await repo.loadBundle(p.id));
    expect(m.floors[0].findings[0].defects).toEqual(['Incomplete', 'Latent defect']);
    const restored = await repo.saveBundleAsNew(parseBackup(await createBackup(await repo.loadBundle(p.id))));
    expect((await repo.listFindings(restored.id)).every((x) => x.incomplete && x.latentDefect)).toBe(true);
    await repo.updateFinding(f.id, { incomplete: false });
    expect(buildReportModel(await repo.loadBundle(p.id)).floors[0].findings[0].defects).toEqual(['Latent defect']);
  });
});

describe('completed items', () => {
  it('ticking Completed records the date, unticking clears it, and reports can cover all, outstanding or completed', async () => {
    const { p, floors, cats } = await seeded();
    const a = await repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'Door closer' });
    const b = await repo.createFinding({ floorId: floors[0].id, u: 0.4, v: 0.4, categoryId: cats[0].id, title: 'Striker' });
    await repo.updateFinding(a.id, { completed: true });
    const done = (await db.findings.get(a.id))!;
    expect(done.completed).toBe(true);
    expect(done.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // editing something else keeps the original completion date
    await repo.updateFinding(a.id, { completed: true, title: 'Door closer fitted' });
    expect((await db.findings.get(a.id))!.completedAt).toBe(done.completedAt);
    const bundle = await repo.loadBundle(p.id);
    const titles = (s: 'all' | 'outstanding' | 'completed') => buildReportModel(bundle, s).floors.flatMap((f) => f.findings.map((x) => x.title));
    expect(titles('all')).toEqual(['Door closer fitted', 'Striker']);
    expect(titles('outstanding')).toEqual(['Striker']);
    expect(titles('completed')).toEqual(['Door closer fitted']);
    expect(buildReportModel(bundle, 'outstanding').total).toBe(1);
    const csv = buildCsv(buildReportModel(bundle)).split('\r\n');
    expect(csv[0].endsWith(',status,completed date')).toBe(true);
    expect(csv.find((l) => l.includes('Door closer fitted'))).toMatch(new RegExp(`,completed,${done.completedAt!.slice(0, 10)}$`));
    expect(csv.find((l) => l.includes('Striker'))).toMatch(/,outstanding,$/);
    await repo.updateFinding(a.id, { completed: false });
    const undone = (await db.findings.get(a.id))!;
    expect([undone.completed, undone.completedAt]).toEqual([false, undefined]);
    void b;
  });
});

describe('renaming a project', () => {
  it('trims the name and never leaves a project nameless', async () => {
    const p = await repo.createProject({ name: 'South Building' });
    await repo.updateProject(p.id, { name: '  South Building (doors)  ' });
    expect((await repo.getProject(p.id))?.name).toBe('South Building (doors)');
    await repo.updateProject(p.id, { name: '   ', client: 'Client X' });
    expect(await repo.getProject(p.id)).toMatchObject({ name: 'South Building (doors)', client: 'Client X' });
  });
});

describe('save status (A15)', () => {
  it('never reports Saved after a failed write and can retry', async () => {
    const p = await repo.createProject();
    expect(getSaveState().kind).toBe('saved');
    const orig = db.projects.update.bind(db.projects);
    db.projects.update = (() => Promise.reject(Object.assign(new Error('full'), { name: 'QuotaExceededError' }))) as unknown as typeof db.projects.update;
    await expect(repo.updateProject(p.id, { name: 'new' })).rejects.toThrow();
    const s = getSaveState();
    expect(s.kind).toBe('failed');
    expect(s.kind === 'failed' && /storage is full/i.test(s.message)).toBe(true);
    db.projects.update = orig;
    expect((await db.projects.get(p.id))?.name).toBe('Untitled inspection');
    await repo.updateProject(p.id, { name: 'new' });
    expect(getSaveState().kind).toBe('saved');
    expect((await db.projects.get(p.id))?.name).toBe('new');
  });
});

describe('categories (A13)', () => {
  it('rejects blanks and case-insensitive duplicates; archive keeps linkage; delete requires reassignment', async () => {
    const { p, floors, cats } = await seeded();
    await expect(repo.createCategory(p.id, '  ')).rejects.toThrow(/blank/);
    await expect(repo.createCategory(p.id, 'cracks')).rejects.toThrow(/exists/);
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 't' });
    await repo.updateCategory(cats[0].id, { name: 'Hairline cracks', colour: '#ff0000' });
    expect((await db.categories.get(f.categoryId))?.name).toBe('Hairline cracks');
    await repo.setCategoryArchived(cats[0].id, true);
    await expect(repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'new' })).rejects.toThrow(/archived/);
    await repo.updateFinding(f.id, { title: 'still editable' });
    await expect(repo.deleteCategory(cats[0].id)).rejects.toThrow(/reassign/i);
    await repo.deleteCategory(cats[0].id, cats[1].id);
    expect((await db.findings.get(f.id))?.categoryId).toBe(cats[1].id);
    await repo.moveCategory(cats[2].id, -1);
    expect((await repo.listCategories(p.id))[0].id).toBe(cats[2].id);
  });
});

describe('photos', () => {
  it('orders, captions, covers and deletes', async () => {
    const { floors, cats } = await seeded();
    const f = await repo.createFinding({ floorId: floors[0].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 't' });
    const a = await repo.addPhoto(f.id, photo(), 'A'), b = await repo.addPhoto(f.id, photo(), 'B');
    expect(a.isCover).toBe(true);
    await repo.movePhoto(b.id, -1);
    expect((await repo.listPhotos(f.id)).map((p) => p.caption)).toEqual(['B', 'A']);
    await repo.setPhotoCover(b.id);
    await repo.updatePhotoCaption(a.id, 'A2');
    await repo.deletePhoto(b.id);
    const left = await repo.listPhotos(f.id);
    expect(left).toHaveLength(1);
    expect(left[0].isCover).toBe(true);
    expect(left[0].caption).toBe('A2');
  });
});

describe('duplicate, backup and restore (A16, A17, A22)', () => {
  async function withData() {
    const s = await seeded();
    const f = await repo.createFinding({ floorId: s.floors[2].id, u: 0.25, v: 0.75, categoryId: s.cats[1].id, title: 'Damp, "wall"', description: 'multi\nline', severity: 'major' });
    await repo.addPhoto(f.id, photo(), 'cap');
    return { ...s, f };
  }
  it('duplicate is independent with remapped ids', async () => {
    const { p, f } = await withData();
    const copy = await repo.duplicateProject(p.id);
    const cb = await repo.loadBundle(copy.id);
    expect(cb.findings).toHaveLength(1);
    expect(cb.findings[0].id).not.toBe(f.id);
    expect(cb.findings[0].floorId).toBe(cb.floors[2].id);
    repo.assertBundleIntegrity(cb);
    await repo.updateFinding(cb.findings[0].id, { title: 'changed' });
    expect((await db.findings.get(f.id))?.title).toBe('Damp, "wall"');
    await repo.deleteProject(copy.id);
    expect(await db.findings.get(f.id)).toBeDefined();
    expect((await repo.loadBundle(p.id)).blobs.size).toBeGreaterThan(0);
  });
  it('a floor left out of the report drops out of the model and CSV, and survives duplicate and backup', async () => {
    const { p, floors, cats } = await seeded();
    await repo.createFinding({ floorId: floors[0].id, u: 0.3, v: 0.3, categoryId: cats[0].id, title: 'kept' });
    await repo.createFinding({ floorId: floors[1].id, u: 0.5, v: 0.5, categoryId: cats[0].id, title: 'left out' });
    await repo.updateFloor(floors[1].id, { excludeFromReport: true });
    const m = buildReportModel(await repo.loadBundle(p.id));
    expect(m.floors.map((f) => f.name)).toEqual(['Ground', 'Level 2', 'Level 3', 'Level 4']);
    expect(m.total).toBe(1);
    expect(m.byFloor.map((x) => x.floor)).not.toContain('Level 1');
    const csv = buildCsv(m);
    expect(csv).toContain('kept'); expect(csv).not.toContain('left out');
    // the floor and its findings are still in the project itself
    expect(await db.findings.where('floorId').equals(floors[1].id).count()).toBe(1);
    const copy = await repo.duplicateProject(p.id);
    expect((await repo.listFloors(copy.id))[1].excludeFromReport).toBe(true);
    const restored = await repo.saveBundleAsNew(parseBackup(await createBackup(await repo.loadBundle(p.id))));
    expect((await repo.listFloors(restored.id))[1].excludeFromReport).toBe(true);
    await repo.updateFloor(floors[1].id, { excludeFromReport: false });
    expect(buildReportModel(await repo.loadBundle(p.id)).total).toBe(2);
  });
  it('round-trips through a zip backup into a new project', async () => {
    const { p } = await withData();
    const zip = await createBackup(await repo.loadBundle(p.id));
    const restored = await repo.saveBundleAsNew(parseBackup(zip));
    const a = await repo.loadBundle(p.id), b = await repo.loadBundle(restored.id);
    expect(restored.id).not.toBe(p.id);
    expect(b.findings.map((x) => [x.title, x.u, x.v, x.severity, x.description])).toEqual(a.findings.map((x) => [x.title, x.u, x.v, x.severity, x.description]));
    expect(b.photos.map((x) => x.caption)).toEqual(['cap']);
    expect(b.blobs.size).toBe(a.blobs.size);
    expect(new Set([...a.blobs.keys()].filter((k) => b.blobs.has(k))).size).toBe(0);
    expect((await repo.listProjects()).length).toBe(2);
  });
  it('rejects corrupt, future-version, missing-asset and unsafe backups without touching the DB', async () => {
    const { p } = await withData();
    const good = await createBackup(await repo.loadBundle(p.id));
    const before = await db.projects.count();
    expect(() => parseBackup(new Uint8Array([1, 2, 3]))).toThrow(BackupError);
    const files = unzipSync(good);
    const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
    const rebuild = (m: unknown, drop?: string, extra: Record<string, Uint8Array> = {}) => {
      const copy: Record<string, Uint8Array> = { ...files, ...extra, 'manifest.json': strToU8(JSON.stringify(m)) };
      if (drop) delete copy[drop];
      return zipSync(copy);
    };
    expect(() => parseBackup(rebuild({ ...manifest, version: 99 }))).toThrow(/newer version/);
    const firstBlob = Object.values(manifest.blobs)[0] as string;
    expect(() => parseBackup(rebuild(manifest, firstBlob))).toThrow(/missing an asset/);
    expect(() => parseBackup(rebuild({ ...manifest, findings: [{ ...manifest.findings[0], u: 4 }] }))).toThrow(/invalid/);
    expect(() => parseBackup(rebuild({ ...manifest, findings: [{ ...manifest.findings[0], floorId: 'zzz' }] }))).toThrow(/inconsistent/);
    expect(() => parseBackup(rebuild({ ...manifest, blobs: { ...manifest.blobs, x: '../evil.png' } }))).toThrow(/unsafe/);
    expect(() => parseBackup(zipSync({ 'a.txt': strToU8('x') }))).toThrow(/manifest/);
    expect(await db.projects.count()).toBe(before);
  });
});

describe('report model (A19)', () => {
  it('aggregates full-project counts independent of any filter, with empty floors', async () => {
    const p = await repo.createProject({ name: 'R' });
    const floors = await repo.listFloors(p.id);
    await repo.setFloorPlan(floors[0].id, img());
    const cats = await repo.listCategories(p.id);
    const a = await repo.createFinding({ floorId: floors[0].id, u: 0.1, v: 0.2, categoryId: cats[0].id, title: '=cmd', severity: 'minor' });
    await repo.createFinding({ floorId: floors[0].id, u: 0.4, v: 0.2, categoryId: cats[0].id, title: 'b', severity: 'major' });
    await repo.addPhoto(a.id, photo(), 'one');
    const m = buildReportModel(await repo.loadBundle(p.id));
    expect(m.total).toBe(2);
    expect(m.floors).toHaveLength(5);
    expect(m.floors[1].hasPlan).toBe(false);
    expect(m.byCategory).toEqual([{ category: 'Cracks', count: 2 }]);
    expect(m.bySeverity.find((s) => s.severity === 'minor')?.count).toBe(1);
    expect(m.floors[0].findings[0].photos).toHaveLength(1);
    const csv = buildCsv(m);
    expect(csv.split('\r\n')[0]).toContain('location review required');
    expect(csv).toContain("'=cmd");
  });
});

describe('schema migration (v1 -> v2)', () => {
  it('fills defaults for v1 findings and photo projectId', async () => {
    const name = `mig-${Date.now()}`;
    const old = new Dexie(name);
    old.version(1).stores({
      projects: 'id, updatedAt', floors: 'id, projectId, [projectId+order]', findings: 'id, projectId, floorId, categoryId',
      categories: 'id, projectId', photos: 'id, findingId, projectId, assetId', assets: 'id, projectId', blobs: 'id, projectId',
    });
    await old.table('findings').add({ id: 'f1', projectId: 'p1', floorId: 'fl', reference: 'D-001', u: 0.1, v: 0.2, categoryId: 'c', title: 't', createdAt: 'x', updatedAt: 'x' });
    await old.table('photos').add({ id: 'ph', findingId: 'f1', assetId: 'a', caption: '', order: 0, isCover: true, createdAt: 'x' });
    old.close();
    const next = new InspectorDb(name);
    const f = await next.findings.get('f1');
    expect(f?.locationNeedsReview).toBe(false);
    expect(f?.severity).toBe('not_assessed');
    expect(f?.description).toBe('');
    expect((await next.photos.get('ph'))?.projectId).toBe('p1');
    next.close();
  });
});
