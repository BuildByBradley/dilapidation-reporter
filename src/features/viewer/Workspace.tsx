import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { go } from '../../app/App';
import { SaveIndicator } from '../../components/SaveIndicator';
import { CloudStatus } from '../../components/Cloud';
import { StorageBar, useStorageUsage } from '../../components/StorageBar';
import { HelpButton } from '../../components/Help';
import { useProjectRole } from '../../sync/cloud';
import { ShareDialog } from '../projects/ShareDialog';
import { Confirm, Dialog, useToast } from '../../components/ui';
import { db } from '../../data/db';
import { flushAll } from '../../data/flush';
import { acquireProjectLock, locksSupported, type LockHandle } from '../../data/projectLock';
import * as repo from '../../data/repo';
import type { UV } from '../../lib/coords';
import { createBackup } from '../../lib/backup';
import { downloadBlob } from '../../lib/imaging';
import { useLive } from '../../lib/useLive';
import { RenumberDialog } from '../findings/RenumberDialog';
import type { Asset, Category, Finding, Floor, InteractionMode, Photo, ViewerMode } from '../../lib/types';
import { DEFAULT_REPORT_TITLE, DEFECT_FLAGS, REPORT_SCOPES, REPORT_TITLE_SUGGESTIONS, type DefectFlag } from '../../lib/types';
import { InspectorField, LogoField } from '../projects/ProjectFields';
import { CategoriesDialog } from '../categories/CategoriesDialog';
import { FindingEditor } from '../findings/FindingEditor';
import { FindingsList } from '../findings/FindingsList';
import { PlacementPanel, emptyForm, type NewFindingForm } from '../findings/PlacementPanel';
import { ImportDialog } from '../imports/ImportDialog';
import { FloorList } from './FloorList';
import { ALL_FINDINGS, buildReportModel, draftSummary, inReport, parseReportOptions, reportCoverage, reportQuery, type ReportOptions } from '../../lib/report';
import { ViewerPane } from './ViewerPane';
import type { Draft } from './engine';

type LockState = 'pending' | 'held' | 'readonly';
type Drawer = null | 'top' | 'left' | 'right';

/** Phone / small-tablet layout: the plan fills the screen and everything else lives behind edge tabs. */
/** Phone layout: narrow screens, and short ones (a phone held sideways is wide but only ~370-450 px tall). */
const COMPACT_QUERY = '(max-width: 900px), (max-height: 560px)';
function useCompact() {
  const [c, setC] = useState(() => typeof window !== 'undefined' && window.matchMedia(COMPACT_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(COMPACT_QUERY);
    const on = () => setC(mq.matches);
    mq.addEventListener('change', on); on();
    return () => mq.removeEventListener('change', on);
  }, []);
  return c;
}

export function Workspace({ projectId }: { projectId: string }) {
  const toast = useToast();
  const [project, projectReady] = useLive(() => db.projects.get(projectId), [projectId], undefined);
  const [floors] = useLive(() => repo.listFloors(projectId), [projectId], [] as Floor[]);
  const [findings] = useLive(() => repo.listFindings(projectId), [projectId], [] as Finding[]);
  const [categories] = useLive(() => repo.listCategories(projectId), [projectId], [] as Category[]);
  const [photos] = useLive(() => db.photos.where('projectId').equals(projectId).sortBy('order'), [projectId], [] as Photo[]);
  const [assets] = useLive(() => db.assets.where('projectId').equals(projectId).toArray(), [projectId], [] as Asset[]);

  const [viewer, setViewer] = useState<ViewerMode>({ kind: 'overview3d' });
  const [interaction, setInteraction] = useState<InteractionMode>({ kind: 'navigate' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(null);
  const [form, setForm] = useState<NewFindingForm>(emptyForm());
  const [pendingPhotos, setPendingPhotos] = useState<repo.ProcessedImage[]>([]);
  const [sheetMag, setSheetMag] = useState<HTMLCanvasElement | null>(null);
  const [magCrop, setMagCrop] = useState(120);
  const [importFor, setImportFor] = useState<string | null>(null);
  const [showCats, setShowCats] = useState(false);
  const [showRenumber, setShowRenumber] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState<null | (() => void)>(null);
  const [lock, setLock] = useState<LockState>('pending');
  const compact = useCompact();
  const storage = useStorageUsage(projectId);
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [sheetOpen, setSheetOpen] = useState(true);
  const lockRef = useRef<LockHandle | null>(null);
  const lastCategory = useRef('');

  const role = useProjectRole(projectId);
  const viewOnly = role === 'viewer';
  const readOnly = lock === 'readonly' || viewOnly;
  useEffect(() => {
    // Retry briefly: React StrictMode (dev) mounts, unmounts and remounts, so the first claim may still be
    // releasing when the second asks. A genuinely different tab keeps the lock and stays denied.
    let cancelled = false;
    let handle: LockHandle | null = null;
    (async () => {
      for (let i = 0; i < 5 && !cancelled; i++) {
        const h = await acquireProjectLock(projectId);
        if (cancelled) { h?.release(); return; }
        if (h) { handle = h; lockRef.current = h; setLock('held'); return; }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!cancelled) setLock('readonly');
    })();
    return () => { cancelled = true; handle?.release(); if (lockRef.current === handle) lockRef.current = null; };
  }, [projectId]);
  const retryLock = async () => {
    const h = await acquireProjectLock(projectId);
    if (h) { lockRef.current = h; setLock('held'); } else toast('error', 'The project is still open for editing in another tab.');
  };

  const floorMap = useMemo(() => new Map(floors.map((f) => [f.id, f])), [floors]);
  // "Report floors only": the viewer shows just the floors ticked to be in the report (remembered on this device).
  const [reportOnly, setReportOnly] = useState(() => { try { return localStorage.getItem('viewReportFloorsOnly') === '1'; } catch { return false; } });
  const toggleReportOnly = () => setReportOnly((v) => { try { localStorage.setItem('viewReportFloorsOnly', v ? '0' : '1'); } catch { /* this session only */ } return !v; });
  const viewFloors = useMemo(() => (reportOnly ? floors.filter((f) => !f.excludeFromReport) : floors), [floors, reportOnly]);
  const assetMap = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const counts = useMemo(() => findings.reduce<Record<string, number>>((m, f) => ({ ...m, [f.floorId]: (m[f.floorId] ?? 0) + 1 }), {}), [findings]);
  const selected = findings.find((f) => f.id === selectedId) ?? null;
  const placing = interaction.kind !== 'navigate';
  const formDirty = interaction.kind === 'placePin' && !!(form.title || form.description || form.locationNotes || pendingPhotos.length);
  const currentFloorId = 'floorId' in viewer ? viewer.floorId : null;

  // clear the selection only when a finding we have seen disappears (a just-created one may not be in the live list yet)
  const seenIds = useRef(new Set<string>());
  useEffect(() => {
    if (selectedId && seenIds.current.has(selectedId) && !findings.some((f) => f.id === selectedId)) setSelectedId(null);
    findings.forEach((f) => seenIds.current.add(f.id));
  }, [findings, selectedId]);
  // if the displayed floor loses its plan or is removed, return to overview
  useEffect(() => {
    if (currentFloorId && floors.length && !floorMap.get(currentFloorId)?.planAssetId) setViewer({ kind: 'overview3d' });
  }, [floors, currentFloorId, floorMap]);
  // ...and likewise when it is hidden by "Report floors only"
  useEffect(() => {
    if (reportOnly && currentFloorId && floorMap.get(currentFloorId)?.excludeFromReport) setViewer({ kind: 'overview3d' });
  }, [reportOnly, currentFloorId, floorMap]);

  useEffect(() => { if (selectedId || draft || interaction.kind !== 'navigate') { setSheetOpen(true); setDrawer(null); } }, [selectedId, draft, interaction.kind]);

  const cancelPlacement = useCallback(() => { setInteraction({ kind: 'navigate' }); setDraft(null); setForm(emptyForm(lastCategory.current)); setPendingPhotos([]); }, []);
  const guardDiscard = (proceed: () => void) => { if (formDirty && draft) setDiscard(() => proceed); else proceed(); };

  const selectFloor = (id: string) => {
    const f = floorMap.get(id);
    if (!f) return;
    if (!f.planAssetId) { setImportFor(id); return; }
    // picking a floor that "Report floors only" hides shows all floors again, so the floor can be seen
    if (reportOnly && f.excludeFromReport) { setReportOnly(false); try { localStorage.setItem('viewReportFloorsOnly', '0'); } catch { /* ignore */ } toast('info', `${f.name} is not in the report — showing all floors`); }
    guardDiscard(() => {
      cancelPlacement();
      setViewer((v) => ({ kind: v.kind === 'floor2d' ? 'floor2d' : 'isolated3d', floorId: id }));
      setSelectedId((s) => (s && findings.find((x) => x.id === s)?.floorId === id ? s : null));
    });
  };
  const toOverview = () => guardDiscard(() => { cancelPlacement(); setViewer({ kind: 'overview3d' }); setSelectedId(null); });
  const toggle2D = () => {
    if (viewer.kind === 'overview3d') { toast('info', 'Select a floor first, then switch to 2D.'); return; }
    setViewer(viewer.kind === 'floor2d' ? { kind: 'isolated3d', floorId: viewer.floorId } : { kind: 'floor2d', floorId: viewer.floorId });
  };
  // ‹ › in the finding panel step through the findings list as it is shown (its filters and search included)
  const [shownIds, setShownIds] = useState<string[] | null>(null);
  const navOrder = selectedId && shownIds?.includes(selectedId) ? shownIds : findings.map((f) => f.id);
  const navAt = selectedId ? navOrder.indexOf(selectedId) : -1;
  const selectFinding = (id: string) => {
    const f = findings.find((x) => x.id === id);
    if (!f) return;
    const go2 = () => {
      cancelPlacement();
      setSelectedId(id); setPanelOpen(true);
      if (currentFloorId !== f.floorId) setViewer({ kind: viewer.kind === 'floor2d' ? 'floor2d' : 'isolated3d', floorId: f.floorId });
    };
    if (currentFloorId !== f.floorId) guardDiscard(go2); else go2();
  };
  const nav = navAt < 0 ? undefined : {
    position: navAt + 1, total: navOrder.length,
    prev: navAt > 0 ? () => selectFinding(navOrder[navAt - 1]) : undefined,
    next: navAt < navOrder.length - 1 ? () => selectFinding(navOrder[navAt + 1]) : undefined,
  };
  const togglePlace = () => {
    if (readOnly || viewer.kind === 'overview3d') return;
    if (placing) { guardDiscard(cancelPlacement); return; }
    setSelectedId(null); setInteraction({ kind: 'placePin' }); setDraft(null); setForm(emptyForm(lastCategory.current)); setPendingPhotos([]); setPanelOpen(true);
  };
  const startRelocate = (id: string) => {
    const f = findings.find((x) => x.id === id);
    if (!f || readOnly) return;
    if (currentFloorId !== f.floorId) setViewer({ kind: viewer.kind === 'floor2d' ? 'floor2d' : 'isolated3d', floorId: f.floorId });
    setInteraction({ kind: 'relocatePin', findingId: id }); setDraft({ floorId: f.floorId, u: f.u, v: f.v, relocating: true }); setPanelOpen(true);
  };
  const onPlace = (floorId: string, uv: UV) => setDraft({ floorId, u: uv.u, v: uv.v, relocating: interaction.kind === 'relocatePin' });
  const onEscape = () => { if (placing) guardDiscard(cancelPlacement); };

  const draftAsset = draft ? assetMap.get(floorMap.get(draft.floorId)?.planAssetId ?? '') : undefined;
  const nudge = (dx: number, dy: number) => {
    if (!draft || !draftAsset) return;
    setDraft({ ...draft, u: Math.min(1, Math.max(0, draft.u + dx / draftAsset.width)), v: Math.min(1, Math.max(0, draft.v + dy / draftAsset.height)) });
  };
  const confirmPlacement = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      if (interaction.kind === 'relocatePin') {
        await repo.relocateFinding(interaction.findingId, draft.u, draft.v);
        setSelectedId(interaction.findingId);
        toast('ok', 'Pin relocated');
      } else {
        const f = await repo.createFinding({ floorId: draft.floorId, u: draft.u, v: draft.v, categoryId: form.categoryId, title: form.title, severity: form.severity, description: form.description, locationNotes: form.locationNotes, titleLink: form.titleLink, descriptionLink: form.descriptionLink, incomplete: form.incomplete, latentDefect: form.latentDefect });
        lastCategory.current = form.categoryId;
        // The finding is saved first; photos follow. A failed photo leaves the finding in place and says which.
        let failed = 0;
        for (const img of pendingPhotos) { try { await repo.addPhoto(f.id, img); } catch { failed++; } }
        setSelectedId(f.id);
        if (failed) toast('error', `${f.reference} saved, but ${failed} photo${failed === 1 ? '' : 's'} could not be attached. Add ${failed === 1 ? 'it' : 'them'} again from the finding.`);
        else toast('ok', pendingPhotos.length ? `${f.reference} saved with ${pendingPhotos.length} photo${pendingPhotos.length === 1 ? '' : 's'}` : `${f.reference} saved`);
      }
      setInteraction({ kind: 'navigate' }); setDraft(null); setForm(emptyForm(lastCategory.current)); setPendingPhotos([]);
    } catch (e) {
      toast('error', `Not saved: ${e instanceof Error ? e.message : String(e)} Your entries are still here — try again.`);
    } finally { setSaving(false); }
  };

  const leave = async () => { await flushAll(); go('/'); };
  const [reportAsk, setReportAsk] = useState(false);
  const openReport = async (o: ReportOptions) => {
    try { localStorage.setItem(`report-options:${projectId}`, reportQuery(o)); } catch { /* remembered for this visit only */ }
    await flushAll(); const q = reportQuery(o); go(`/p/${projectId}/report${q ? `?${q}` : ''}`);
  };
  const backup = async () => {
    try { await flushAll(); downloadBlob(new Blob([new Uint8Array(await createBackup(await repo.loadBundle(projectId)))], { type: 'application/zip' }), `${(project?.name ?? 'project').replace(/[^\w.-]+/g, '_')}-backup.zip`); }
    catch (e) { toast('error', e instanceof Error ? e.message : String(e)); }
  };

  if (!project) return <div className="page"><header className="topbar"><a href="#/">← Projects</a></header><main className="content">{projectReady ? <p>This project was not found. It may have been deleted. <a href="#/">Back to projects</a></p> : <p role="status">Loading…</p>}</main></div>;

  const placementFloor = draft ? floorMap.get(draft.floorId) : undefined;
  const relocFinding = interaction.kind === 'relocatePin' ? findings.find((f) => f.id === interaction.findingId) : undefined;
  const reviewCount = findings.filter((f) => f.locationNeedsReview).length;

  const viewerPane = (
    <ViewerPane
      floors={viewFloors} hiddenCount={floors.length - viewFloors.length} reportOnly={reportOnly} onToggleReportOnly={toggleReportOnly} findings={findings} categories={categories} mode={viewer} interaction={interaction} selectedId={selectedId} draft={draft} readOnly={readOnly} compact={compact}
      onFloorPick={selectFloor} onSelect={selectFinding} onPlace={onPlace} onEscape={onEscape} onReturn={toOverview} onToggle2D={toggle2D} onTogglePlace={togglePlace}
      onNotice={(t) => toast('info', t)} sheetMagnifier={sheetMag} magCrop={magCrop}
    />
  );
  const headerContent = (
    <>
      <button className="link" onClick={leave} aria-label="Back to projects">← Projects</button>
      <ProjectName project={project} readOnly={readOnly} />
      <SaveIndicator />
      <CloudStatus />
      <StorageBar projectId={projectId} />
      <span className="spacer" />
      <HelpButton />
      <button onClick={() => { setDrawer(null); toggle2D(); }} aria-pressed={viewer.kind === 'floor2d'}>{viewer.kind === 'floor2d' ? '3D view' : '2D view'}</button>
      <button className="primary" onClick={() => setReportAsk(true)}>Report</button>
      <div className="menu">
        <button aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>Project ▾</button>
        {menuOpen && (
          <div className="menu-list" role="menu" onClick={() => { setMenuOpen(false); setDrawer(null); }}>
            <button role="menuitem" onClick={() => setShowShare(true)}>Share project…</button>
            <button role="menuitem" onClick={() => setShowDetails(true)}>Project details</button>
            <button role="menuitem" onClick={() => setShowCats(true)}>Categories</button>
            <button role="menuitem" disabled={readOnly} onClick={() => setShowRenumber(true)}>Renumber findings…</button>
            <button role="menuitem" onClick={backup}>Back up project</button>
            <button role="menuitem" onClick={() => repo.duplicateProject(projectId).then(() => toast('ok', 'Project duplicated')).catch((e) => toast('error', String(e)))}>Duplicate project</button>
          </div>
        )}
      </div>
    </>
  );
  const banners = (
    <>
      {viewOnly && (
        <div className="banner" role="status" data-testid="viewonly-banner">This project is shared with you as a <strong>viewer</strong>: you can look around and print reports, but not change anything.</div>
      )}
      {readOnly && !viewOnly && (
        <div className="banner warn" role="alert" data-testid="readonly-banner">
          This project is open for editing in another tab or window, so this tab is <strong>read-only</strong> to avoid overwriting changes. <button onClick={retryLock}>Try again</button>
        </div>
      )}
      {!locksSupported() && <div className="banner warn small">This browser cannot prevent the same project being edited in two tabs. Keep it open in one tab only.</div>}
      {storage.level !== 'ok' && <div className={`banner ${storage.level === 'crit' ? 'warn' : 'warn small'}`} role={storage.level === 'crit' ? 'alert' : undefined} data-testid="storage-banner">{storage.level === 'crit' ? '⚠ Storage is almost full on this device.' : 'Storage is getting full on this device.'} Download a backup and clear finished projects before adding more photos.</div>}
      {reviewCount > 0 && <div className="banner warn small" data-testid="review-banner">⚠ {reviewCount} finding{reviewCount === 1 ? ' needs' : 's need'} a location review after a plan replacement. They are flagged in the list and in the report.</div>}
    </>
  );
  const editorNode =
    draft && placementFloor && draftAsset ? (
      <PlacementPanel
        mode={interaction.kind === 'relocatePin' ? 'relocate' : 'new'} reference={relocFinding?.reference} floorName={placementFloor.name}
        u={draft.u} v={draft.v} assetWidth={draftAsset.width} assetHeight={draftAsset.height} categories={categories} form={form} setForm={setForm}
        onNudge={nudge} onConfirm={confirmPlacement} onCancel={() => guardDiscard(cancelPlacement)} busy={saving}
        compact={compact} magnifierRef={setSheetMag} magCrop={magCrop} setMagCrop={setMagCrop} onShowPlan={() => setSheetOpen(false)} pendingPhotos={pendingPhotos} setPendingPhotos={setPendingPhotos} findings={findings}
      />
    ) : placing ? (
      <section className="editor"><h2>{interaction.kind === 'relocatePin' ? 'Relocate pin' : 'Add pin'}</h2><p>Tap the plan where the condition is. A target and magnifier will appear so you can fine-tune before saving.</p>
        {formDirty && <p className="small">Draft entries are kept until you cancel.</p>}<button onClick={() => guardDiscard(cancelPlacement)}>Cancel</button></section>
    ) : selected ? (
      <FindingEditor key={selected.id} nav={nav} finding={selected} allFindings={findings} categories={categories} floors={floors} photos={photos.filter((p) => p.findingId === selected.id)} readOnly={readOnly}
        onRelocate={() => startRelocate(selected.id)} onDeleted={() => setSelectedId(null)} onClose={() => setSelectedId(null)} />
    ) : null;
  const findingsList = <FindingsList findings={findings} floors={floors} categories={categories} selectedId={selectedId} onShown={setShownIds} onSelect={(id) => { setDrawer(null); selectFinding(id); setSheetOpen(true); }} />;
  const srLive = (
    <div className="sr-only" aria-live="polite" data-testid="sr-selection">
      {selected ? `Selected ${selected.reference}: ${selected.title}. ${floorMap.get(selected.floorId)?.name}. ${categories.find((c) => c.id === selected.categoryId)?.name}. Severity ${selected.severity.replace('_', ' ')}.` : ''}
    </div>
  );
  const dialogs = (
    <>
      {importFor && <ImportDialog floors={floors} startFloorId={importFor} findingCounts={counts} onClose={() => setImportFor(null)} />}
      {showCats && <CategoriesDialog projectId={projectId} onClose={() => setShowCats(false)} />}
      {showRenumber && <RenumberDialog projectId={projectId} onClose={() => setShowRenumber(false)} />}
      {showShare && <ShareDialog projectId={projectId} projectName={project.name} onClose={() => setShowShare(false)} />}
      {showDetails && <ProjectDetails project={project} onClose={() => setShowDetails(false)} readOnly={readOnly} />}
      {reportAsk && <ReportChoice projectId={projectId} findings={findings} floors={floors} onCancel={() => setReportAsk(false)} onOpen={(o) => { setReportAsk(false); void openReport(o); }} />}
      {discard && (
        <Confirm title="Discard the pin you are placing?" confirmLabel="Discard" danger onCancel={() => setDiscard(null)} onConfirm={() => { const d = discard; setDiscard(null); d(); }}>
          <p>You have drafted finding details that have not been saved. Discarding removes them.</p>
        </Confirm>
      )}
    </>
  );

  if (compact) {
    const floorName = currentFloorId ? floorMap.get(currentFloorId)?.name : undefined;
    const tabLabel = floorName ? `${floorName} · ${viewer.kind === 'floor2d' ? '2D' : '3D'}` : project.name;
    const attention = readOnly || reviewCount > 0;
    const toggle = (d: Exclude<Drawer, null>) => { setMenuOpen(false); setDrawer((cur) => (cur === d ? null : d)); };
    const sheetTitle = draft ? (interaction.kind === 'relocatePin' ? 'Relocate pin' : 'New finding') : placing ? 'Add pin' : selected ? `${selected.reference} — ${selected.title}` : '';
    return (
      <div className="page workspace compact" data-testid="workspace-compact">
        <main className="ws-full">{viewerPane}</main>

        <button className="edge-tab tab-top" aria-expanded={drawer === 'top'} aria-controls="drawer-top" onClick={() => toggle('top')}>
          {attention ? '⚠ ' : ''}☰ {tabLabel} ▾
        </button>
        <button className="edge-tab tab-left" aria-expanded={drawer === 'left'} aria-controls="drawer-left" onClick={() => toggle('left')}>Floors ›</button>
        <button className="edge-tab tab-right" aria-expanded={drawer === 'right'} aria-controls="drawer-right" onClick={() => toggle('right')}>‹ Findings {findings.length}</button>

        {drawer && <div className="scrim" data-testid="scrim" onClick={() => { setDrawer(null); setMenuOpen(false); }} />}

        <section id="drawer-top" className={`drawer drawer-top${drawer === 'top' ? ' open' : ''}`} aria-label="Menu" inert={drawer !== 'top'}>
          <div className="topbar">{headerContent}</div>
          {banners}
          <p className="small muted drawer-help"><b>1 finger</b> drag sideways rotates (view angle is locked) · <b>2 fingers</b> pan and pinch zoom · in 2D one finger pans.</p>
          <button className="drawer-close" onClick={() => { setDrawer(null); setMenuOpen(false); }}>Close ▴</button>
        </section>
        <aside id="drawer-left" className={`drawer drawer-left${drawer === 'left' ? ' open' : ''}`} aria-label="Floors" inert={drawer !== 'left'}>
          <button className="drawer-close" onClick={() => setDrawer(null)}>‹ Close</button>
          <FloorList projectId={projectId} floors={floors} counts={counts} mode={viewer} readOnly={readOnly}
            onSelect={(id) => { setDrawer(null); selectFloor(id); }} onImport={(id) => { setDrawer(null); setImportFor(id); }} onOverview={() => { setDrawer(null); toOverview(); }} />
        </aside>
        <aside id="drawer-right" className={`drawer drawer-right${drawer === 'right' ? ' open' : ''}`} aria-label="Findings" inert={drawer !== 'right'}>
          <button className="drawer-close" onClick={() => setDrawer(null)}>Close ›</button>
          {findingsList}
        </aside>

        {editorNode && (
          <section className={`ws-sheet${sheetOpen ? '' : ' collapsed'}${draft && sheetOpen ? ' full' : ''}`} aria-label="Finding details" data-testid="bottom-sheet">
            <button className="sheet-head" aria-expanded={sheetOpen} onClick={() => setSheetOpen(!sheetOpen)}>
              <span className="grabber" aria-hidden="true" /><span className="sheet-title">{sheetTitle}</span><span aria-hidden="true">{sheetOpen ? '▾' : '▴'}</span>
            </button>
            {sheetOpen && <div className="sheet-body">{editorNode}</div>}
          </section>
        )}
        {srLive}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="page workspace">
      <header className="topbar">{headerContent}</header>
      {banners}
      <div className={`ws-body${panelOpen ? '' : ' panel-closed'}`}>
        <aside className="ws-left">
          <FloorList projectId={projectId} floors={floors} counts={counts} mode={viewer} readOnly={readOnly} onSelect={selectFloor} onImport={setImportFor} onOverview={toOverview} />
        </aside>
        <main className="ws-main">{viewerPane}</main>
        <aside className="ws-right" aria-label="Findings panel">
          <button className="sheet-toggle" aria-expanded={panelOpen} onClick={() => setPanelOpen(!panelOpen)}>{panelOpen ? 'Hide panel ▼' : `Findings (${findings.length}) ▲`}</button>
          {panelOpen && (
            <div className="ws-right-scroll">
              {editorNode}
              {findingsList}
            </div>
          )}
        </aside>
      </div>
      {srLive}
      {dialogs}
    </div>
  );
}

/** Asked when opening the report: which defect types (Incomplete, Latent defect, either or both) and which status. */
function ReportChoice({ projectId, findings, floors, onOpen, onCancel }: { projectId: string; findings: Finding[]; floors: Floor[]; onOpen(o: ReportOptions): void; onCancel(): void }) {
  const [o, setO] = useState<ReportOptions>(() => { try { return parseReportOptions(localStorage.getItem(`report-options:${projectId}`) ?? ''); } catch { return ALL_FINDINGS; } });
  const inReportFloors = new Set(floors.filter((f) => !f.excludeFromReport).map((f) => f.id));
  const pool = findings.filter((f) => inReportFloors.has(f.floorId));
  const count = pool.filter((f) => inReport(f, o)).length;
  const toggle = (k: DefectFlag, on: boolean) => setO({ ...o, types: DEFECT_FLAGS.map((d) => d.key).filter((x) => (x === k ? on : o.types.includes(x))) });
  return (
    <Dialog title="Which report?" onClose={onCancel} footer={<><button onClick={onCancel}>Cancel</button><button className="primary" onClick={() => onOpen(o)}>Open report</button></>}>
      <form className="report-choice" onSubmit={(e) => { e.preventDefault(); onOpen(o); }}>
        <fieldset>
          <legend>Defect type</legend>
          {DEFECT_FLAGS.map((d) => {
            const n = pool.filter((f) => f[d.key] && inReport(f, { ...o, types: [] })).length;
            return <label key={d.key} className="inline"><input type="checkbox" checked={o.types.includes(d.key)} onChange={(e) => toggle(d.key, e.target.checked)} /> {d.label} report <span className="muted small">({n})</span></label>;
          })}
          <p className="small muted">Tick one or both. Leave both unticked for a report of all findings.</p>
        </fieldset>
        <fieldset>
          <legend>Status</legend>
          {REPORT_SCOPES.map((s) => (
            <label key={s.value} className="inline"><input type="radio" name="report-scope" checked={o.scope === s.value} onChange={() => setO({ ...o, scope: s.value })} /> {s.label}</label>
          ))}
        </fieldset>
        <p data-testid="report-choice-count"><strong>{count}</strong> finding{count === 1 ? '' : 's'} will be in the report{o.types.length || o.scope !== 'all' ? ` (${[reportCoverage(o).heading, reportCoverage(o).scope].filter(Boolean).join(', ').toLowerCase()})` : ''}.</p>
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}

/** The project's name in the top bar: click (or tap) it to rename in place. Enter or leaving the box saves; Esc cancels. */
function ProjectName({ project, readOnly }: { project: ProjectT; readOnly: boolean }) {
  const toast = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  const done = useRef(false);
  if (draft === null) {
    return (
      <h1 title={readOnly ? project.name : `${project.name} — click to rename`}>
        {readOnly ? project.name : <button className="name-edit" aria-label={`Rename project ${project.name}`} onClick={() => { done.current = false; setDraft(project.name); }}>{project.name}<span className="pencil" aria-hidden="true">✎</span></button>}
      </h1>
    );
  }
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const name = draft.trim();
    setDraft(null);
    if (!save || !name || name === project.name) { if (save && !name) toast('info', 'A project needs a name — kept the old one'); return; }
    repo.updateProject(project.id, { name }).then(() => toast('ok', `Renamed to “${name}”`), (e) => toast('error', e instanceof Error ? e.message : String(e)));
  };
  return (
    <form className="name-form" onSubmit={(e) => { e.preventDefault(); finish(true); }}>
      <input className="name-input" aria-label="Project name" value={draft} autoFocus maxLength={120}
        onFocus={(e) => e.target.select()} onChange={(e) => setDraft(e.target.value)} onBlur={() => finish(true)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } }} />
    </form>
  );
}

function ProjectDetails({ project, onClose, readOnly }: { project: ProjectT; onClose: () => void; readOnly: boolean }) {
  const toast = useToast();
  const [d, setD] = useState({ name: project.name, siteName: project.siteName, address: project.address, client: project.client, inspector: project.inspector, inspectionDate: project.inspectionDate, reference: project.reference, notes: project.notes, summary: project.summary ?? '', reportTitle: project.reportTitle ?? '', logo: project.logo ?? '' });
  const draft = async () => {
    const text = draftSummary(buildReportModel(await repo.loadBundle(project.id)), d);
    if (d.summary.trim() && !window.confirm('Replace the current summary with a fresh draft from the findings?')) return;
    setD({ ...d, summary: text });
  };
  const set = (k: keyof typeof d) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });
  const save = async () => {
    if (readOnly || !d.name.trim()) return;
    try { await repo.updateProject(project.id, d); onClose(); } catch (e) { toast('error', e instanceof Error ? e.message : String(e)); }
  };
  return (
    <Dialog title="Project details" onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={readOnly || !d.name.trim()} onClick={() => void save()}>Save</button></>}>
      <form className="form-grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label>Project name<input value={d.name} onChange={set('name')} aria-invalid={!d.name.trim()} />{!d.name.trim() && <span className="error small">A project needs a name.</span>}</label>
        <label className="span2">Report title <span className="muted small">(heading on the report cover — pick one or type your own)</span>
          <input list="report-title-options" value={d.reportTitle} onChange={set('reportTitle')} placeholder={DEFAULT_REPORT_TITLE} />
          <datalist id="report-title-options">{REPORT_TITLE_SUGGESTIONS.map((t) => <option key={t} value={t} />)}</datalist>
        </label>
        <label>Property / site<input value={d.siteName} onChange={set('siteName')} /></label>
        <label className="span2">Address<input value={d.address} onChange={set('address')} /></label>
        <label>Client<input value={d.client} onChange={set('client')} /></label>
        <InspectorField value={d.inspector} onChange={(v) => setD({ ...d, inspector: v })} disabled={readOnly} />
        <label>Inspection date<input type="date" value={d.inspectionDate} onChange={set('inspectionDate')} /></label>
        <label>Reference<input value={d.reference} onChange={set('reference')} /></label>
        <LogoField value={d.logo} onChange={(v) => setD({ ...d, logo: v })} disabled={readOnly} />
        <label className="span2">Notes<textarea rows={3} value={d.notes} onChange={set('notes')} /></label>
        <label className="span2">Report summary <span className="muted small">(the Summary page of the report — what the client reads first)</span>
          <textarea rows={7} value={d.summary} onChange={set('summary')} placeholder="Overall condition, the main issues and what needs attention. Use “Draft from findings” for a first version." />
        </label>
        <div className="span2 row"><button type="button" disabled={readOnly} onClick={() => void draft().catch((e) => toast('error', String(e)))}>Draft from findings</button><span className="small muted">Builds a neutral first draft from the recorded findings; edit it before issuing.</span></div>
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
type ProjectT = import('../../lib/types').Project;
