import { db } from './db';
import { tracked } from './saveStatus';
import { cleanFloorCode, floorCode, formatReference, nowIso, referenceNumber, referencePrefix, uuid } from '../lib/ids';
import { isValidUv } from '../lib/coords';
import {
  DEFAULT_FLOOR_NAMES, FLOOR_COUNT, STARTER_CATEGORIES,
  type Asset, type BlobRecord, type Category, type Finding, type Floor, type Photo, type Project, type Severity,
} from '../lib/types';

export type ProcessedImage = {
  filename: string; mime: string; width: number; height: number;
  original: Blob; display: Blob; thumbnail: Blob; report?: Blob;
  sourcePage?: number; orientation?: number;
};

export type ProjectBundle = {
  project: Project; floors: Floor[]; categories: Category[]; findings: Finding[];
  photos: Photo[]; assets: Asset[]; blobs: Map<string, Blob>;
};

export class RepoError extends Error {}

// ---------- projects ----------
/** Email of whoever is signed in on this device (set by the sync layer), recorded as a new project's creator. */
let creatorEmail: string | undefined;
export function setCreatorEmail(email: string | undefined) { creatorEmail = email || undefined; }

export type ProjectInput = Partial<Pick<Project, 'name' | 'siteName' | 'address' | 'client' | 'inspector' | 'inspectionDate' | 'reference' | 'notes' | 'summary' | 'reportTitle' | 'logo'>>;

export async function createProject(input: ProjectInput = {}, opts: { isSample?: boolean } = {}): Promise<Project> {
  return tracked(async () => {
    const t = nowIso();
    const project: Project = {
      id: uuid(), name: input.name?.trim() || 'Untitled inspection', siteName: input.siteName ?? '', address: input.address ?? '',
      client: input.client ?? '', inspector: input.inspector ?? '', inspectionDate: input.inspectionDate || t.slice(0, 10),
      reference: input.reference ?? '', notes: input.notes ?? '', ...(input.reportTitle?.trim() ? { reportTitle: input.reportTitle.trim() } : {}), ...(input.logo ? { logo: input.logo } : {}), ...(creatorEmail ? { createdBy: creatorEmail } : {}), nextFindingNumber: 1, isSample: opts.isSample, createdAt: t, updatedAt: t,
    };
    const floors: Floor[] = Array.from({ length: FLOOR_COUNT }, (_, i) => ({
      id: uuid(), projectId: project.id, name: DEFAULT_FLOOR_NAMES[i], order: i, displayWidth: 100, createdAt: t, updatedAt: t,
    }));
    const categories: Category[] = STARTER_CATEGORIES.map((c, i) => ({
      id: uuid(), projectId: project.id, name: c.name, colour: c.colour, order: i, archived: false,
    }));
    await db.transaction('rw', db.projects, db.floors, db.categories, async () => {
      await db.projects.add(project);
      await db.floors.bulkAdd(floors);
      await db.categories.bulkAdd(categories);
    });
    return project;
  });
}

export async function updateProject(id: string, patch: ProjectInput): Promise<void> {
  // a project always has a name: a blank one keeps the current name; surrounding spaces are dropped
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    patch = { ...patch }; if (name) patch.name = name; else delete patch.name;
  }
  return tracked(async () => {
    const n = await db.projects.update(id, { ...patch, updatedAt: nowIso() });
    if (!n) throw new RepoError('Project not found');
  });
}
const touch = (projectId: string) => db.projects.update(projectId, { updatedAt: nowIso() });

export type ProjectSummary = Project & { floorCount: number; findingCount: number };
export async function listProjects(): Promise<ProjectSummary[]> {
  const projects = await db.projects.orderBy('updatedAt').reverse().toArray();
  return Promise.all(projects.map(async (p) => ({
    ...p,
    floorCount: (await db.floors.where('projectId').equals(p.id).toArray()).filter((f) => f.planAssetId).length,
    findingCount: await db.findings.where('projectId').equals(p.id).count(),
  })));
}
export const getProject = (id: string) => db.projects.get(id);

export async function deleteProject(id: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.categories, db.photos, db.assets, db.blobs], async () => {
    await Promise.all([
      db.floors.where('projectId').equals(id).delete(), db.findings.where('projectId').equals(id).delete(),
      db.categories.where('projectId').equals(id).delete(), db.photos.where('projectId').equals(id).delete(),
      db.assets.where('projectId').equals(id).delete(), db.blobs.where('projectId').equals(id).delete(),
    ]);
    await db.projects.delete(id);
  }));
}

/**
 * Remove a project from this device only — nothing is deleted in the cloud (used when leaving a shared project).
 * Its sync bookkeeping goes in the same transaction, so the sync engine does not mistake this for a deletion.
 */
export async function removeProjectLocally(id: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.categories, db.photos, db.assets, db.blobs, db.sync], async () => {
    await db.sync.filter((s) => s.projectId === id).delete();
    await Promise.all([
      db.floors.where('projectId').equals(id).delete(), db.findings.where('projectId').equals(id).delete(),
      db.categories.where('projectId').equals(id).delete(), db.photos.where('projectId').equals(id).delete(),
      db.assets.where('projectId').equals(id).delete(), db.blobs.where('projectId').equals(id).delete(),
    ]);
    await db.projects.delete(id);
  }));
}

// ---------- bundles (duplicate / backup / restore) ----------
export async function loadBundle(projectId: string): Promise<ProjectBundle> {
  const project = await db.projects.get(projectId);
  if (!project) throw new RepoError('Project not found');
  const [floors, categories, findings, photos, assets, blobRows] = await Promise.all([
    db.floors.where('projectId').equals(projectId).sortBy('order'),
    db.categories.where('projectId').equals(projectId).sortBy('order'),
    db.findings.where('projectId').equals(projectId).sortBy('reference'),
    db.photos.where('projectId').equals(projectId).toArray(),
    db.assets.where('projectId').equals(projectId).toArray(),
    db.blobs.where('projectId').equals(projectId).toArray(),
  ]);
  return { project, floors, categories, findings, photos, assets, blobs: new Map(blobRows.map((b) => [b.id, b.data])) };
}

/** Validate that every reference in a bundle resolves. Throws RepoError describing the first problem. */
export function assertBundleIntegrity(b: ProjectBundle): void {
  const floorIds = new Set(b.floors.map((f) => f.id)), catIds = new Set(b.categories.map((c) => c.id));
  const assetIds = new Set(b.assets.map((a) => a.id)), findingIds = new Set(b.findings.map((f) => f.id));
  for (const a of b.assets) {
    for (const id of [a.originalBlobId, a.displayBlobId, a.thumbnailBlobId, a.reportBlobId]) {
      if (id && !b.blobs.has(id)) throw new RepoError(`Missing image data for asset "${a.filename}"`);
    }
  }
  for (const f of b.floors) if (f.planAssetId && !assetIds.has(f.planAssetId)) throw new RepoError(`Floor "${f.name}" references a missing plan`);
  for (const f of b.findings) {
    if (!floorIds.has(f.floorId)) throw new RepoError(`Finding ${f.reference} references a missing floor`);
    if (!catIds.has(f.categoryId)) throw new RepoError(`Finding ${f.reference} references a missing category`);
    if (!isValidUv(f.u, f.v)) throw new RepoError(`Finding ${f.reference} has coordinates outside the plan`);
  }
  for (const p of b.photos) {
    if (!findingIds.has(p.findingId)) throw new RepoError('A photo references a missing finding');
    if (!assetIds.has(p.assetId)) throw new RepoError('A photo references a missing image');
  }
}

/** Write a bundle as a brand-new project with fresh IDs (atomic). Returns the new project. */
export async function saveBundleAsNew(b: ProjectBundle, nameSuffix = ''): Promise<Project> {
  assertBundleIntegrity(b);
  return tracked(async () => {
    const map = new Map<string, string>();
    const m = (id: string) => { let n = map.get(id); if (!n) { n = uuid(); map.set(id, n); } return n; };
    const t = nowIso();
    const project: Project = { ...b.project, id: uuid(), name: b.project.name + nameSuffix, createdAt: t, updatedAt: t };
    // A copy belongs to whoever made it (a copy made while signed out keeps the original creator).
    if (creatorEmail) project.createdBy = creatorEmail;
    const pid = project.id;
    const mo = (id?: string) => (id ? m(id) : undefined);
    const floors = b.floors.map((f): Floor => ({ ...f, id: m(f.id), projectId: pid, planAssetId: mo(f.planAssetId) }));
    const categories = b.categories.map((c): Category => ({ ...c, id: m(c.id), projectId: pid }));
    const findings = b.findings.map((f): Finding => ({ ...f, id: m(f.id), projectId: pid, floorId: m(f.floorId), categoryId: m(f.categoryId) }));
    const assets = b.assets.map((a): Asset => ({
      ...a, id: m(a.id), projectId: pid, originalBlobId: m(a.originalBlobId), displayBlobId: m(a.displayBlobId),
      thumbnailBlobId: m(a.thumbnailBlobId), reportBlobId: mo(a.reportBlobId),
    }));
    const photos = b.photos.map((p): Photo => ({ ...p, id: m(p.id), projectId: pid, findingId: m(p.findingId), assetId: m(p.assetId) }));
    const blobs: BlobRecord[] = [...b.blobs].map(([id, data]) => ({ id: m(id), projectId: pid, data }));
    await db.transaction('rw', [db.projects, db.floors, db.findings, db.categories, db.photos, db.assets, db.blobs], async () => {
      await db.projects.add(project);
      await db.floors.bulkAdd(floors); await db.categories.bulkAdd(categories); await db.findings.bulkAdd(findings);
      await db.assets.bulkAdd(assets); await db.photos.bulkAdd(photos); await db.blobs.bulkAdd(blobs);
    });
    return project;
  });
}
export async function duplicateProject(id: string): Promise<Project> {
  return saveBundleAsNew(await loadBundle(id), ' (copy)');
}

// ---------- floors & plans ----------
/** Floors in display order. Ties (two floors with the same order, e.g. added on two devices) keep a stable order. */
export async function listFloors(projectId: string): Promise<Floor[]> {
  const all = await db.floors.where('projectId').equals(projectId).toArray();
  return all.sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
/**
 * Reference prefix of each floor (in floor order): its own code, or one taken from its name. Two floors never share
 * a prefix — a repeat gets a letter (L1, L1B).
 */
export function floorCodes(floors: Floor[]): Map<string, string> {
  const out = new Map<string, string>(), used = new Set<string>();
  for (const f of floors) {
    const base = cleanFloorCode(f.code ?? '') || floorCode(f.name);
    let code = base;
    for (let i = 1; used.has(code.toUpperCase()); i++) code = base + String.fromCharCode(65 + i);
    used.add(code.toUpperCase()); out.set(f.id, code);
  }
  return out;
}

export async function updateFloor(id: string, patch: Partial<Pick<Floor, 'name' | 'displayWidth' | 'code' | 'excludeFromReport'>>): Promise<void> {
  if (patch.code !== undefined) patch = { ...patch, code: cleanFloorCode(patch.code) };
  return tracked(async () => {
    const f = await db.floors.get(id);
    if (!f) throw new RepoError('Floor not found');
    const next = { ...patch };
    if (next.name !== undefined) next.name = next.name.trim() || f.name;
    if (next.displayWidth !== undefined && !(next.displayWidth > 0 && Number.isFinite(next.displayWidth))) delete next.displayWidth;
    await db.floors.update(id, { ...next, updatedAt: nowIso() });
    await touch(f.projectId);
  });
}
/** Add an empty floor on top of the stack, named after the next level number. */
export async function addFloor(projectId: string): Promise<Floor> {
  return tracked(() => db.transaction('rw', db.floors, db.projects, async () => {
    const all = await listFloors(projectId);
    const names = new Set(all.map((f) => f.name.trim().toLowerCase()));
    let n = all.length;
    while (names.has(`level ${n}`)) n++;
    const t = nowIso();
    const floor: Floor = { id: uuid(), projectId, name: n === 0 ? 'Ground' : `Level ${n}`, order: (all.at(-1)?.order ?? -1) + 1, displayWidth: 100, createdAt: t, updatedAt: t };
    await db.floors.add(floor);
    await touch(projectId);
    return floor;
  }));
}
/** Remove a floor along with its plan and every finding (and photo) on it. */
export async function deleteFloor(id: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.floors, db.findings, db.photos, db.assets, db.blobs, db.projects], async () => {
    const f = await db.floors.get(id);
    if (!f) return;
    const fs = await db.findings.where('floorId').equals(id).toArray();
    for (const x of fs) await deleteFindingInTx(x.id);
    await db.floors.delete(id);
    if (f.planAssetId) await removeAsset(f.planAssetId);
    await touch(f.projectId);
  }));
}
/** Swap floor order with neighbour (-1 up / +1 down). */
export async function moveFloor(id: string, dir: -1 | 1): Promise<void> {
  return tracked(() => db.transaction('rw', db.floors, db.projects, async () => {
    const f = await db.floors.get(id);
    if (!f) throw new RepoError('Floor not found');
    const all = await listFloors(f.projectId);
    const i = all.findIndex((x) => x.id === id), j = i + dir;
    if (j < 0 || j >= all.length) return;
    // Renumber the whole list: swapping two equal order values would change nothing.
    [all[i], all[j]] = [all[j], all[i]];
    for (const [k, x] of all.entries()) if (x.order !== k) await db.floors.update(x.id, { order: k });
    await touch(f.projectId);
  }));
}

export type ReplaceMode = 'keep' | 'remove';
/**
 * Atomically install a processed plan on a floor. All blobs are written inside one transaction;
 * if anything fails the previous plan and findings are untouched.
 */
export async function setFloorPlan(floorId: string, img: ProcessedImage, mode: ReplaceMode = 'keep'): Promise<Asset> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.photos, db.assets, db.blobs], async () => {
    const floor = await db.floors.get(floorId);
    if (!floor) throw new RepoError('Floor not found');
    const t = nowIso();
    const ids = { o: uuid(), d: uuid(), t: uuid(), r: img.report ? uuid() : undefined };
    const asset: Asset = {
      id: uuid(), projectId: floor.projectId, kind: 'plan', filename: img.filename, mime: img.mime, width: img.width, height: img.height,
      originalBlobId: ids.o, displayBlobId: ids.d, thumbnailBlobId: ids.t, reportBlobId: ids.r,
      sourcePage: img.sourcePage, orientation: img.orientation, sizeBytes: img.original.size, createdAt: t,
    };
    const rows: BlobRecord[] = [
      { id: ids.o, projectId: floor.projectId, data: img.original },
      { id: ids.d, projectId: floor.projectId, data: img.display },
      { id: ids.t, projectId: floor.projectId, data: img.thumbnail },
    ];
    if (ids.r && img.report) rows.push({ id: ids.r, projectId: floor.projectId, data: img.report });
    await db.blobs.bulkAdd(rows);
    await db.assets.add(asset);
    const old = floor.planAssetId;
    await db.floors.update(floorId, { planAssetId: asset.id, sourcePage: img.sourcePage, updatedAt: t });
    if (old) {
      await removeAsset(old);
      if (mode === 'remove') {
        const fs = await db.findings.where('floorId').equals(floorId).toArray();
        for (const f of fs) await deleteFindingInTx(f.id);
      } else {
        await db.findings.where('floorId').equals(floorId).modify({ locationNeedsReview: true, updatedAt: t });
      }
    }
    await touch(floor.projectId);
    return asset;
  }));
}
/** Delete every finding (pin) on a floor, with their photos. The floor and its plan stay. Returns how many went. */
export async function removeFloorFindings(floorId: string): Promise<number> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.photos, db.assets, db.blobs], async () => {
    const floor = await db.floors.get(floorId);
    if (!floor) throw new RepoError('Floor not found');
    const fs = await db.findings.where('floorId').equals(floorId).toArray();
    for (const f of fs) await deleteFindingInTx(f.id);
    if (fs.length) await touch(floor.projectId);
    return fs.length;
  }));
}
/**
 * Take the plan off a floor, keeping the floor itself (name, prefix, order) so a plan can be imported again later.
 * Pins have nothing to sit on without a plan, so the floor's findings and their photos are deleted with it.
 */
export async function removeFloorPlan(floorId: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.photos, db.assets, db.blobs], async () => {
    const floor = await db.floors.get(floorId);
    if (!floor) throw new RepoError('Floor not found');
    if (!floor.planAssetId) return;
    const fs = await db.findings.where('floorId').equals(floorId).toArray();
    for (const f of fs) await deleteFindingInTx(f.id);
    await db.floors.update(floorId, { planAssetId: undefined, sourcePage: undefined, updatedAt: nowIso() });
    await removeAsset(floor.planAssetId);
    await touch(floor.projectId);
  }));
}
async function removeAsset(assetId: string) {
  const a = await db.assets.get(assetId);
  if (!a) return;
  const refs = await db.photos.where('assetId').equals(assetId).count();
  const floorRefs = await db.floors.where('projectId').equals(a.projectId).filter((f) => f.planAssetId === assetId).count();
  if (refs + floorRefs > 0) return; // still referenced
  await db.blobs.bulkDelete([a.originalBlobId, a.displayBlobId, a.thumbnailBlobId, ...(a.reportBlobId ? [a.reportBlobId] : [])]);
  await db.assets.delete(assetId);
}
export async function countFloorFindings(floorId: string) {
  return db.findings.where('floorId').equals(floorId).count();
}

// ---------- findings ----------
export type NewFinding = {
  floorId: string; u: number; v: number; categoryId: string; title: string;
  severity?: Severity; description?: string; locationNotes?: string;
  incomplete?: boolean; latentDefect?: boolean;
  /** Link the title / description to wording already used in the project (see {@link WordingChoice}). */
  titleLink?: WordingChoice; descriptionLink?: WordingChoice;
};

// ---------- linked wording (titles and descriptions) ----------
/** Fields whose wording can be reused and linked, like a SketchUp component. */
export type WordingField = 'title' | 'description';
const LINK_KEY = { title: 'titleLinkId', description: 'descriptionLinkId' } as const;
const linkOf = (f: Finding, field: WordingField) => f[LINK_KEY[field]];

/**
 * A wording already used in the project, offered as a suggestion: either a linked group (findings sharing a
 * link id) or the unlinked findings that happen to have exactly this text.
 */
export type WordingChoice = { text: string; linkId?: string };
export type WordingSuggestion = WordingChoice & { count: number; references: string[] };

/** Every distinct wording of a field in a set of findings, most used first. */
export function wordingSuggestions(findings: Finding[], field: WordingField): WordingSuggestion[] {
  const groups = new Map<string, WordingSuggestion>();
  for (const f of findings) {
    const text = f[field];
    if (!text.trim()) continue;
    const linkId = linkOf(f, field);
    const key = linkId ? `link:${linkId}` : `text:${text}`;
    const g = groups.get(key) ?? { text, linkId, count: 0, references: [] };
    g.count++; g.references.push(f.reference);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}

/** Suggestions matching what has been typed: every typed word must appear; wording that starts with it ranks first. */
export function matchWording(all: WordingSuggestion[], typed: string, limit = 6): WordingSuggestion[] {
  const q = typed.trim().toLowerCase();
  if (q.length < 2) return [];
  const words = q.split(/\s+/);
  return all
    .filter((s) => s.text.trim().toLowerCase() !== q && words.every((w) => s.text.toLowerCase().includes(w)))
    .map((s) => ({ s, starts: s.text.toLowerCase().startsWith(q) ? 0 : 1 }))
    .sort((a, b) => a.starts - b.starts)
    .slice(0, limit).map((x) => x.s);
}

const inProject = (projectId: string) => db.findings.where('projectId').equals(projectId);

/**
 * Resolve a choice to a link id inside a transaction, linking the unlinked findings that share its text.
 * Undefined when no other finding uses the wording any more (nothing to link to).
 */
async function resolveLink(projectId: string, field: WordingField, choice: WordingChoice, exceptId?: string): Promise<string | undefined> {
  if (choice.linkId && await inProject(projectId).filter((f) => f.id !== exceptId && linkOf(f, field) === choice.linkId).count()) return choice.linkId;
  const same = inProject(projectId).filter((f) => f.id !== exceptId && !linkOf(f, field) && f[field] === choice.text);
  if (!(await same.count())) return undefined;
  const linkId = uuid();
  await same.modify({ [LINK_KEY[field]]: linkId, updatedAt: nowIso() });
  return linkId;
}
/** The current wording of a link group (it may have been edited since a suggestion was shown). */
async function groupText(projectId: string, field: WordingField, linkId: string | undefined, exceptId?: string) {
  if (!linkId) return undefined;
  return (await inProject(projectId).filter((x) => x.id !== exceptId && linkOf(x, field) === linkId).first())?.[field];
}

/** Give a finding a title or description already used in the project, linked to the findings that use it. */
export async function linkWording(findingId: string, field: WordingField, choice: WordingChoice): Promise<void> {
  return tracked(() => db.transaction('rw', [db.findings, db.projects], async () => {
    const f = await db.findings.get(findingId);
    if (!f) throw new RepoError('Finding not found');
    const old = linkOf(f, field);
    await db.findings.update(findingId, { [LINK_KEY[field]]: undefined });
    const linkId = await resolveLink(f.projectId, field, choice, findingId);
    const text = (await groupText(f.projectId, field, linkId, findingId)) ?? choice.text;
    await db.findings.update(findingId, { [LINK_KEY[field]]: linkId, [field]: text, updatedAt: nowIso() });
    if (old) await dissolveIfAlone(f.projectId, field, old);
    await touch(f.projectId);
  }));
}

/** "Make unique": this finding keeps its current wording but stops sharing it. */
export async function unlinkWording(findingId: string, field: WordingField): Promise<void> {
  return tracked(() => db.transaction('rw', [db.findings, db.projects], async () => {
    const f = await db.findings.get(findingId);
    const old = f && linkOf(f, field);
    if (!f || !old) return;
    await db.findings.update(findingId, { [LINK_KEY[field]]: undefined, updatedAt: nowIso() });
    await dissolveIfAlone(f.projectId, field, old);
    await touch(f.projectId);
  }));
}

/** A link with a single member links nothing: drop it. */
async function dissolveIfAlone(projectId: string, field: WordingField, linkId: string) {
  const left = await inProject(projectId).filter((x) => linkOf(x, field) === linkId).toArray();
  if (left.length === 1) await db.findings.update(left[0].id, { [LINK_KEY[field]]: undefined });
}

export async function createFinding(input: NewFinding): Promise<Finding> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.categories], async () => {
    if (!isValidUv(input.u, input.v)) throw new RepoError('Pin location is outside the floor plan');
    if (!input.title.trim()) throw new RepoError('A title is required');
    const floor = await db.floors.get(input.floorId);
    if (!floor) throw new RepoError('Floor not found');
    const cat = await db.categories.get(input.categoryId);
    if (!cat || cat.projectId !== floor.projectId) throw new RepoError('Choose a category');
    if (cat.archived) throw new RepoError('That category is archived');
    const project = await db.projects.get(floor.projectId);
    if (!project) throw new RepoError('Project not found');
    const t = nowIso();
    // References run per floor: G-001, G-002… on Ground, L1-001… on Level 1. Never reused.
    const code = floorCodes(await listFloors(project.id)).get(floor.id)!;
    const onFloor = await db.findings.where('projectId').equals(project.id).toArray();
    const highest = Math.max(0, ...onFloor.filter((x) => referencePrefix(x.reference).toUpperCase() === code.toUpperCase()).map((x) => referenceNumber(x.reference)));
    const number = Math.max(floor.numberedAs === code ? floor.nextFindingNumber ?? 1 : 1, highest + 1);
    const finding: Finding = {
      id: uuid(), projectId: project.id, floorId: floor.id, reference: formatReference(number, code),
      u: input.u, v: input.v, categoryId: cat.id, severity: input.severity ?? 'not_assessed', title: input.title.trim(),
      description: input.description ?? '', locationNotes: input.locationNotes ?? '', locationNeedsReview: false, createdAt: t, updatedAt: t,
      ...(input.incomplete ? { incomplete: true } : {}), ...(input.latentDefect ? { latentDefect: true } : {}),
    };
    for (const [field, choice] of [['title', input.titleLink], ['description', input.descriptionLink]] as const) {
      if (!choice) continue;
      const linkId = await resolveLink(project.id, field, choice);
      if (linkId) finding[LINK_KEY[field]] = linkId;
      finding[field] = (await groupText(project.id, field, linkId)) ?? choice.text;
    }
    await db.findings.add(finding);
    await db.floors.update(floor.id, { nextFindingNumber: number + 1, numberedAs: code });
    await db.projects.update(project.id, { updatedAt: t });
    return finding;
  }));
}
export type FindingPatch = Partial<Pick<Finding, 'title' | 'description' | 'locationNotes' | 'severity' | 'categoryId' | 'floorId' | 'incomplete' | 'latentDefect' | 'completed'>>;
export async function updateFinding(id: string, patch: FindingPatch): Promise<void> {
  return tracked(() => db.transaction('rw', [db.findings, db.categories, db.projects], async () => {
    const f = await db.findings.get(id);
    if (!f) throw new RepoError('Finding not found');
    if (patch.title !== undefined && !patch.title.trim()) throw new RepoError('A title is required');
    if (patch.categoryId && patch.categoryId !== f.categoryId) {
      const c = await db.categories.get(patch.categoryId);
      if (!c || c.archived) throw new RepoError('That category is not available');
    }
    const t = nowIso();
    // ticking "Completed" records when; unticking clears it
    const done = patch.completed === undefined ? {} : patch.completed ? { completedAt: f.completed ? f.completedAt ?? t : t } : { completedAt: undefined };
    await db.findings.update(id, { ...patch, ...done, updatedAt: t });
    // linked wording: a new title / description goes to every finding that shares it
    for (const field of ['title', 'description'] as const) {
      const linkId = linkOf(f, field), text = patch[field];
      if (text === undefined || !linkId) continue;
      await inProject(f.projectId).filter((x) => x.id !== id && linkOf(x, field) === linkId).modify({ [field]: text, updatedAt: t });
    }
    await touch(f.projectId);
  }));
}
export async function relocateFinding(id: string, u: number, v: number): Promise<void> {
  return tracked(async () => {
    if (!isValidUv(u, v)) throw new RepoError('Pin location is outside the floor plan');
    const f = await db.findings.get(id);
    if (!f) throw new RepoError('Finding not found');
    await db.findings.update(id, { u, v, locationNeedsReview: false, updatedAt: nowIso() });
    await touch(f.projectId);
  });
}
export async function clearLocationReview(id: string): Promise<void> {
  return tracked(async () => { await db.findings.update(id, { locationNeedsReview: false, updatedAt: nowIso() }); });
}
async function deleteFindingInTx(id: string) {
  const f = await db.findings.get(id);
  if (!f) return;
  const photos = await db.photos.where('findingId').equals(id).toArray();
  await db.photos.bulkDelete(photos.map((p) => p.id));
  for (const p of photos) await removeAsset(p.assetId);
  await db.findings.delete(id);
  for (const field of ['title', 'description'] as const) { const l = linkOf(f, field); if (l) await dissolveIfAlone(f.projectId, field, l); }
}
export async function deleteFinding(id: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.findings, db.photos, db.assets, db.blobs, db.floors, db.projects], async () => {
    const f = await db.findings.get(id);
    await deleteFindingInTx(id);
    if (f) await touch(f.projectId);
  }));
}
/**
 * Copy a finding to other floors: same position on the plan, title, category, severity, description, notes and
 * photos (captions, order, cover). Each copy gets the next number on its floor. The photo images are shared, not
 * duplicated, so copies cost no extra storage or upload; editing a copy's photos later does not affect the original.
 */
export async function copyFindingToFloors(findingId: string, floorIds: string[]): Promise<Finding[]> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings, db.categories, db.photos], async () => {
    const src = await db.findings.get(findingId);
    if (!src) throw new RepoError('Finding not found');
    const photos = await listPhotos(findingId);
    const out: Finding[] = [];
    for (const floorId of floorIds) {
      const floor = await db.floors.get(floorId);
      if (!floor || floor.projectId !== src.projectId) throw new RepoError('Floor not found');
      const copy = await createFinding({ floorId, u: src.u, v: src.v, categoryId: src.categoryId, title: src.title, severity: src.severity,
        description: src.description, locationNotes: src.locationNotes, incomplete: src.incomplete, latentDefect: src.latentDefect,
        titleLink: src.titleLinkId ? { text: src.title, linkId: src.titleLinkId } : undefined,
        descriptionLink: src.descriptionLinkId ? { text: src.description, linkId: src.descriptionLinkId } : undefined });
      const t = nowIso();
      await db.photos.bulkAdd(photos.map((p) => ({ ...p, id: uuid(), findingId: copy.id, createdAt: t })));
      out.push(copy);
    }
    return out;
  }));
}
/** Findings floor by floor (in floor order), then by number. */
export async function listFindings(projectId: string): Promise<Finding[]> {
  const [floors, findings] = await Promise.all([listFloors(projectId), db.findings.where('projectId').equals(projectId).toArray()]);
  const rank = new Map(floors.map((f, i) => [f.id, i]));
  return findings.sort((a, b) => (rank.get(a.floorId) ?? 1e9) - (rank.get(b.floorId) ?? 1e9) || referenceNumber(a.reference) - referenceNumber(b.reference) || a.reference.localeCompare(b.reference));
}

export type RenumberOrder = 'position' | 'captured';
/** What renumbering would do, floor by floor (for the confirmation). */
export async function renumberPlan(projectId: string, order: RenumberOrder): Promise<{ floor: Floor; code: string; findings: { finding: Finding; reference: string }[] }[]> {
  const floors = await listFloors(projectId);
  const codes = floorCodes(floors);
  const all = await db.findings.where('projectId').equals(projectId).toArray();
  return floors.map((floor) => {
    const code = codes.get(floor.id)!;
    const mine = all.filter((x) => x.floorId === floor.id);
    if (order === 'position') {
      // Reading order on the plan: rows top to bottom (a row is 1/20 of the plan's height), left to right in a row.
      const row = (v: number) => Math.floor(v * 20);
      mine.sort((a, b) => row(a.v) - row(b.v) || a.u - b.u || a.v - b.v);
    } else {
      mine.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || referenceNumber(a.reference) - referenceNumber(b.reference));
    }
    return { floor, code, findings: mine.map((finding, i) => ({ finding, reference: formatReference(i + 1, code) })) };
  });
}
/**
 * Renumber every finding per floor: G-001… on Ground, L1-001… on Level 1, in floor-list order. Each floor's next
 * number continues after its last one. Returns how many references changed.
 */
export async function renumberFindings(projectId: string, order: RenumberOrder): Promise<number> {
  return tracked(() => db.transaction('rw', [db.projects, db.floors, db.findings], async () => {
    const plan = await renumberPlan(projectId, order);
    const t = nowIso();
    let changed = 0;
    for (const { floor, code, findings } of plan) {
      for (const { finding, reference } of findings) {
        if (finding.reference !== reference) { await db.findings.update(finding.id, { reference, updatedAt: t }); changed++; }
      }
      await db.floors.update(floor.id, { nextFindingNumber: findings.length + 1, numberedAs: code, updatedAt: t });
    }
    await touch(projectId);
    return changed;
  }));
}

// ---------- categories ----------
export const listCategories = (projectId: string) => db.categories.where('projectId').equals(projectId).sortBy('order');
function validateCategoryName(name: string, existing: Category[], selfId?: string) {
  const n = name.trim();
  if (!n) throw new RepoError('Category name cannot be blank');
  if (existing.some((c) => c.id !== selfId && !c.archived && c.name.trim().toLowerCase() === n.toLowerCase())) {
    throw new RepoError(`A category named "${n}" already exists`);
  }
  return n;
}
export async function createCategory(projectId: string, name: string, colour = '#555555'): Promise<Category> {
  return tracked(() => db.transaction('rw', db.categories, async () => {
    const all = await listCategories(projectId);
    const cat: Category = { id: uuid(), projectId, name: validateCategoryName(name, all), colour, order: all.length, archived: false };
    await db.categories.add(cat);
    return cat;
  }));
}
const NEW_CATEGORY_COLOURS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#9a6324', '#469990', '#800000', '#808000', '#000075', '#bfa600', '#dc6e9b'];
/** Add a category from a finding's dropdown: given a colour no other category of the project uses yet (if any left). */
export async function quickAddCategory(projectId: string, name: string): Promise<Category> {
  const used = new Set((await listCategories(projectId)).map((c) => c.colour.toLowerCase()));
  return createCategory(projectId, name, NEW_CATEGORY_COLOURS.find((c) => !used.has(c)) ?? '#555555');
}
export async function updateCategory(id: string, patch: { name?: string; colour?: string }): Promise<void> {
  return tracked(() => db.transaction('rw', db.categories, async () => {
    const c = await db.categories.get(id);
    if (!c) throw new RepoError('Category not found');
    const next: Partial<Category> = {};
    if (patch.name !== undefined) next.name = validateCategoryName(patch.name, await listCategories(c.projectId), id);
    if (patch.colour) next.colour = patch.colour;
    await db.categories.update(id, next);
  }));
}
export async function setCategoryArchived(id: string, archived: boolean): Promise<void> {
  return tracked(() => db.transaction('rw', db.categories, async () => {
    const c = await db.categories.get(id);
    if (!c) throw new RepoError('Category not found');
    if (!archived) validateCategoryName(c.name, await listCategories(c.projectId), id);
    await db.categories.update(id, { archived });
  }));
}
export async function moveCategory(id: string, dir: -1 | 1): Promise<void> {
  return tracked(() => db.transaction('rw', db.categories, async () => {
    const c = await db.categories.get(id);
    if (!c) return;
    const all = await listCategories(c.projectId);
    const i = all.findIndex((x) => x.id === id), j = i + dir;
    if (j < 0 || j >= all.length) return;
    [all[i], all[j]] = [all[j], all[i]];
    await Promise.all(all.map((x, k) => db.categories.update(x.id, { order: k })));
  }));
}
/** Permanently delete; findings using it must be reassigned in the same transaction. */
export async function deleteCategory(id: string, reassignTo?: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.categories, db.findings], async () => {
    const c = await db.categories.get(id);
    if (!c) return;
    const used = await db.findings.where('categoryId').equals(id).toArray();
    if (used.length) {
      if (!reassignTo || reassignTo === id) throw new RepoError('Choose a category to reassign existing findings to');
      const target = await db.categories.get(reassignTo);
      if (!target || target.projectId !== c.projectId) throw new RepoError('Reassignment category not found');
      await db.findings.where('categoryId').equals(id).modify({ categoryId: reassignTo, updatedAt: nowIso() });
    }
    await db.categories.delete(id);
  }));
}

// ---------- photos ----------
export async function addPhoto(findingId: string, img: ProcessedImage, caption = ''): Promise<Photo> {
  return tracked(() => db.transaction('rw', [db.findings, db.photos, db.assets, db.blobs, db.projects], async () => {
    const f = await db.findings.get(findingId);
    if (!f) throw new RepoError('Finding not found');
    const t = nowIso();
    // A compact photo stores one image for both original and display (same blob id, stored once).
    const shared = img.display === img.original;
    const ids = { o: uuid(), d: '', t: uuid() };
    ids.d = shared ? ids.o : uuid();
    const asset: Asset = {
      id: uuid(), projectId: f.projectId, kind: 'photo', filename: img.filename, mime: img.mime, width: img.width, height: img.height,
      originalBlobId: ids.o, displayBlobId: ids.d, thumbnailBlobId: ids.t, orientation: img.orientation, sizeBytes: img.original.size, createdAt: t,
    };
    await db.blobs.bulkAdd([
      { id: ids.o, projectId: f.projectId, data: img.original },
      ...(shared ? [] : [{ id: ids.d, projectId: f.projectId, data: img.display }]),
      { id: ids.t, projectId: f.projectId, data: img.thumbnail },
    ]);
    await db.assets.add(asset);
    const existing = await db.photos.where('findingId').equals(findingId).toArray();
    const photo: Photo = {
      id: uuid(), findingId, projectId: f.projectId, assetId: asset.id, caption, order: existing.length,
      isCover: existing.length === 0, createdAt: t,
    };
    await db.photos.add(photo);
    await touch(f.projectId);
    return photo;
  }));
}
/** Swap a saved photo's image (e.g. rotated); caption, order and cover stay. The old image is removed. */
export async function replacePhotoImage(photoId: string, img: ProcessedImage): Promise<void> {
  return tracked(() => db.transaction('rw', [db.photos, db.assets, db.blobs, db.floors, db.projects], async () => {
    const p = await db.photos.get(photoId);
    if (!p) throw new RepoError('Photo not found');
    const old = await db.assets.get(p.assetId);
    const t = nowIso();
    const shared = img.display === img.original;
    const ids = { o: uuid(), d: '', t: uuid() };
    ids.d = shared ? ids.o : uuid();
    const asset: Asset = {
      id: uuid(), projectId: p.projectId, kind: 'photo', filename: old?.filename ?? img.filename, mime: img.mime, width: img.width, height: img.height,
      originalBlobId: ids.o, displayBlobId: ids.d, thumbnailBlobId: ids.t, orientation: 1, sizeBytes: img.original.size, createdAt: t,
    };
    await db.blobs.bulkAdd([
      { id: ids.o, projectId: p.projectId, data: img.original },
      ...(shared ? [] : [{ id: ids.d, projectId: p.projectId, data: img.display }]),
      { id: ids.t, projectId: p.projectId, data: img.thumbnail },
    ]);
    await db.assets.add(asset);
    await db.photos.update(photoId, { assetId: asset.id });
    await removeAsset(p.assetId);
    await touch(p.projectId);
  }));
}
export const listPhotos = (findingId: string) => db.photos.where('findingId').equals(findingId).sortBy('order');
export async function updatePhotoCaption(id: string, caption: string): Promise<void> {
  return tracked(async () => { await db.photos.update(id, { caption }); });
}
export async function setPhotoCover(id: string): Promise<void> {
  return tracked(() => db.transaction('rw', db.photos, async () => {
    const p = await db.photos.get(id);
    if (!p) return;
    const sibs = await db.photos.where('findingId').equals(p.findingId).toArray();
    await Promise.all(sibs.map((s) => db.photos.update(s.id, { isCover: s.id === id })));
  }));
}
export async function movePhoto(id: string, dir: -1 | 1): Promise<void> {
  return tracked(() => db.transaction('rw', db.photos, async () => {
    const p = await db.photos.get(id);
    if (!p) return;
    const sibs = await listPhotos(p.findingId);
    const i = sibs.findIndex((s) => s.id === id), j = i + dir;
    if (j < 0 || j >= sibs.length) return;
    [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
    await Promise.all(sibs.map((s, k) => db.photos.update(s.id, { order: k })));
  }));
}
export async function deletePhoto(id: string): Promise<void> {
  return tracked(() => db.transaction('rw', [db.photos, db.assets, db.blobs, db.floors], async () => {
    const p = await db.photos.get(id);
    if (!p) return;
    await db.photos.delete(id);
    await removeAsset(p.assetId);
    const sibs = await listPhotos(p.findingId);
    await Promise.all(sibs.map((s, k) => db.photos.update(s.id, { order: k, isCover: p.isCover ? k === 0 : s.isCover })));
  }));
}

// ---------- blobs ----------
export async function getBlob(id: string): Promise<Blob | undefined> {
  return (await db.blobs.get(id))?.data;
}
