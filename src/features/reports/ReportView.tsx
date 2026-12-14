import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { referenceNumber, referencePrefix } from '../../lib/ids';
import { go } from '../../app/App';
import { flushAll } from '../../data/flush';
import * as repo from '../../data/repo';
import { downloadBlob, inHostFrame } from '../../lib/imaging';
import { DETAIL_SPAN, KEY_PLAN_SPAN, insetBlob, planSnapshotBlob } from '../../lib/planSnapshot';
import { ALL_FINDINGS, buildCsv, buildReportModel, draftSummary, reportCoverage, reportQuery, type ReportFinding, type ReportModel, type ReportOptions } from '../../lib/report';
import type { Asset, Project } from '../../lib/types';
import { DEFECT_FLAGS, REPORT_SCOPES, reportTitleOf, shortDate, type ReportScope } from '../../lib/types';
import { SaveIndicator } from '../../components/SaveIndicator';
import paragonLogo from '../../assets/paragon-logo.png';
import { isPracticeEmail, listMembers, useProfile, useProjectRole } from '../../sync/cloud';

/** Why an image could not be shown: its file is not on this device (yet), or the browser could not read it. */
type FailWhy = 'missing' | 'unreadable' | 'deleted';
type Failure = { key: string; why?: FailWhy };
type Status = { loaded: number; total: number; failed: Failure[] };
type Track = (ok: boolean, key: string, why?: FailWhy) => void;

/** Widest a logo may be on the cover; a wider one is scaled down and centred in the band. */
const LOGO_MAX_W_MM = 75;
/**
 * Which logo goes on the cover: the project's own logo if one was added under Project details; otherwise the
 * Paragon Architects logo, but only for a project created by a paragon.co.za account; otherwise none.
 * The logo follows the project's creator, so everyone who opens the report sees the same cover.
 */
export function coverLogo(project: Pick<Project, 'logo'>, creatorEmail: string | null | undefined): { src: string; alt: string } | null {
  if (project.logo) return { src: project.logo, alt: 'Company logo' };
  if (isPracticeEmail(creatorEmail)) return { src: paragonLogo, alt: 'Paragon Architects' };
  return null;
}

/**
 * Who created the project. Projects made before this was recorded fall back to their owner: the person viewing,
 * when it is their own (or only on this device), otherwise the owner listed for the shared project.
 */
function useCreatorEmail(projectId: string, createdBy: string | undefined): string | null {
  const me = useProfile()?.email ?? null;
  const role = useProjectRole(projectId);
  const [owner, setOwner] = useState<string | null>(null);
  const needOwner = !createdBy && !!role && role !== 'owner';
  useEffect(() => {
    if (!needOwner) return;
    let live = true;
    listMembers(projectId).then((m) => { if (live) setOwner(m.find((x) => x.role === 'owner')?.email ?? null); }).catch(() => {});
    return () => { live = false; };
  }, [projectId, needOwner]);
  if (createdBy) return createdBy;
  return needOwner ? owner : me;
}

/**
 * Report title and project name with the logo on the right, sized to sit exactly between them: the top of the logo
 * lines up with the top of the title's capitals and its bottom with the baseline of the project name (logos are
 * trimmed to their ink, so the artwork's edges are the letters' edges). The cover font is the device's own, so both
 * lines are measured from the rendered text rather than fixed.
 */
function CoverHeading({ title, name, logo }: { title: string; name: string; logo: { src: string; alt: string } | null }) {
  const wrap = useRef<HTMLDivElement>(null);
  const h1 = useRef<HTMLHeadingElement>(null);
  const titleBase = useRef<HTMLSpanElement>(null);
  const nameBase = useRef<HTMLSpanElement>(null);
  const [band, setBand] = useState<{ top: number; height: number } | null>(null);
  const [loaded, setLoaded] = useState<{ src: string; ratio: number } | null>(null);
  const ratio = logo && loaded?.src === logo.src ? loaded.ratio : null;
  useLayoutEffect(() => {
    if (!logo) return;
    const fit = () => {
      const w = wrap.current, el = h1.current, tb = titleBase.current, nb = nameBase.current;
      const ctx = document.createElement('canvas').getContext('2d');
      if (!w || !el || !tb || !nb || !ctx) return;
      const cs = getComputedStyle(el);
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const capTop = ctx.measureText(title.replace(/[^A-Z]/g, '') || 'H').actualBoundingBoxAscent;
      const y0 = w.getBoundingClientRect().top;
      const top = tb.getBoundingClientRect().bottom - y0 - capTop; // top of the title's capitals
      const bottom = nb.getBoundingClientRect().bottom - y0; // baseline of the project name's first line
      if (capTop > 0 && bottom > top) setBand((b) => (b && Math.abs(b.top - top) < 0.1 && Math.abs(b.height - (bottom - top)) < 0.1 ? b : { top, height: bottom - top }));
    };
    fit();
    void document.fonts?.ready.then(fit);
    window.addEventListener('beforeprint', fit);
    return () => window.removeEventListener('beforeprint', fit);
  }, [title, name, logo]);
  let box: { top: number; width: number; height: number } | null = null;
  if (logo && band && ratio) {
    const maxW = (LOGO_MAX_W_MM * 96) / 25.4;
    const width = Math.min(band.height * ratio, maxW), height = width / ratio;
    box = { top: band.top + (band.height - height) / 2, width, height };
  }
  return (
    <div ref={wrap} className={`cover-heading${logo ? ' has-logo' : ''}`} style={box ? ({ '--logo-w': `${box.width}px` } as React.CSSProperties) : undefined}>
      <h1 ref={h1} data-testid="report-title-row"><span ref={titleBase} className="baseline-probe" aria-hidden="true" /><span data-testid="report-title">{title}</span></h1>
      <h2><span ref={nameBase} className="baseline-probe" aria-hidden="true" />{name}</h2>
      {logo && <img className="cover-logo" src={logo.src} alt={logo.alt} data-testid="report-logo"
        onLoad={(e) => { const i = e.currentTarget; if (logo && i.naturalWidth && i.naturalHeight) setLoaded({ src: logo.src, ratio: i.naturalWidth / i.naturalHeight }); }}
        style={box ? { top: box.top, height: box.height, width: box.width } : { visibility: 'hidden' }} />}
    </div>
  );
}

// Limit simultaneous blob reads so a 500-photo report does not decode everything at once.
let active = 0; const waiting: (() => void)[] = [];
const acquire = () => new Promise<void>((res) => { if (active < 4) { active++; res(); } else waiting.push(() => { active++; res(); }); });
const release = () => { active--; waiting.shift()?.(); };

function useBlobUrl(load: () => Promise<Blob | undefined>, key: string, onDone: Track) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState<FailWhy | null>(null);
  useEffect(() => {
    let live = true, made: string | undefined;
    (async () => {
      await acquire();
      try {
        const b = await load();
        if (!live) return;
        if (!b) throw new Error('missing');
        made = URL.createObjectURL(b); setUrl(made);
      } catch (e) {
        const why: FailWhy = e instanceof Error && (e.message === 'missing' || e.message === 'deleted') ? e.message : 'unreadable';
        if (live) setFailed(why);
        onDone(false, key, why);
      } finally { release(); }
    })();
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { url, failed, setFailed };
}

const FAIL_TEXT: Record<FailWhy, string> = {
  missing: 'Photo not on this device yet',
  unreadable: 'Photo could not be read',
  deleted: 'Photo was deleted — only a broken link is left',
};
function ReportImage({ id, load, alt, className, track }: { id: string; load: () => Promise<Blob | undefined>; alt: string; className?: string; track: Track }) {
  const { url, failed, setFailed } = useBlobUrl(load, id, track);
  if (failed) return <div className={`report-img-placeholder failed ${className ?? ''}`} role="img" aria-label={`${alt}: ${FAIL_TEXT[failed]}`}>⚠ {FAIL_TEXT[failed]}</div>;
  if (!url) return <div className={`report-img-placeholder ${className ?? ''}`}>Loading image…</div>;
  return <img className={className} src={url} alt={alt} decoding="sync" onLoad={() => track(true, id)} onError={() => { setFailed('unreadable'); track(false, id, 'unreadable'); }} />;
}

export function ReportView({ projectId, initial = ALL_FINDINGS }: { projectId: string; initial?: ReportOptions }) {
  const [bundle, setBundle] = useState<repo.ProjectBundle | null>(null);
  const creator = useCreatorEmail(projectId, bundle?.project.createdBy);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ loaded: 0, total: 0, failed: [] });
  const [snaps, setSnaps] = useState<Record<string, Blob>>({});
  const [insets, setInsets] = useState<Record<string, Blob>>({});
  const [details, setDetails] = useState<Record<string, Blob>>({});
  const [fontsReady, setFontsReady] = useState(false);
  const seen = useRef(new Set<string>());
  // which findings the report and CSV cover; changing it re-renders the report from scratch
  const [opts, setOptsState] = useState<ReportOptions>(initial);
  const setOpts = (o: ReportOptions) => {
    seen.current.clear(); setStatus({ loaded: 0, total: 0, failed: [] }); setSnaps({}); setInsets({}); setDetails({}); setOptsState(o);
    // keep the address in step (refresh / bookmark give the same report) without leaving the page
    const q = reportQuery(o);
    try { history.replaceState(null, '', `#/p/${projectId}/report${q ? `?${q}` : ''}`); localStorage.setItem(`report-options:${projectId}`, q); } catch { /* not essential */ }
  };
  const optsKey = reportQuery(opts) || 'all';
  const coverage = reportCoverage(opts);

  useEffect(() => {
    (async () => {
      try { await flushAll(); setBundle(await repo.loadBundle(projectId)); }
      catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    })();
    if (document.fonts?.ready) void document.fonts.ready.then(() => setFontsReady(true)); else setFontsReady(true);
  }, [projectId]);

  const model: ReportModel | null = useMemo(() => (bundle ? buildReportModel(bundle, opts) : null), [bundle, opts]);
  const assets = useMemo(() => new Map<string, Asset>((bundle?.assets ?? []).map((a) => [a.id, a])), [bundle]);

  // plan snapshots + insets are generated from stored coordinates only
  useEffect(() => {
    if (!bundle || !model) return;
    let live = true;
    (async () => {
      const s: Record<string, Blob> = {}, ins: Record<string, Blob> = {}, det: Record<string, Blob> = {};
      for (const f of model.floors) {
        if (!f.planAssetId) continue;
        const a = assets.get(f.planAssetId);
        const blob = a && bundle.blobs.get(a.reportBlobId ?? a.displayBlobId);
        if (!blob) { setStatus((st) => ({ ...st, failed: [...st.failed, { key: `plan-${f.id}`, why: 'missing' }] })); continue; }
        const bmp = await createImageBitmap(blob);
        try {
          s[f.id] = await planSnapshotBlob(bmp, f.findings.map((x) => ({ n: String(referenceNumber(x.reference)), u: x.u, v: x.v, colour: x.categoryColour })));
          for (const x of f.findings) {
            // Key plan (the wider extract, with the detail area outlined) and a closer detail view of the same spot.
            ins[x.id] = await insetBlob(bmp, x.u, x.v, x.categoryColour, undefined, 720, 540, KEY_PLAN_SPAN, DETAIL_SPAN);
            det[x.id] = await insetBlob(bmp, x.u, x.v, x.categoryColour, undefined, 720, 540, DETAIL_SPAN); // no tag: the reference heads the block
          }
        } finally { bmp.close(); }
        if (!live) return;
      }
      setSnaps(s); setInsets(ins); setDetails(det);
    })().catch((e) => setStatus((st) => ({ ...st, failed: [...st.failed, { key: `Plan drawing failed: ${e instanceof Error ? e.message : String(e)}` }] })));
    return () => { live = false; };
  }, [bundle, model, assets]);

  // expected image count: snapshots + insets + photos
  const total = useMemo(() => {
    if (!model) return 0;
    // per finding: key plan + detail (on floors with a plan) and its photos
    return model.floors.filter((f) => f.planAssetId).length
      + model.floors.reduce((n, f) => n + (f.planAssetId ? 2 : 1) * f.findings.length + f.findings.reduce((m, x) => m + x.photos.length, 0), 0);
  }, [model]);
  const track: Track = (ok, key, why) => {
    if (seen.current.has(key + (ok ? '+' : '-'))) return;
    seen.current.add(key + (ok ? '+' : '-'));
    setStatus((s) => ok ? { ...s, loaded: s.loaded + 1 } : { ...s, failed: [...s.failed, { key, why }] });
  };
  // What each image is, in words people use ("D00-012 · Photo 3"), so a failure can be found and fixed.
  const imageNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of model?.floors ?? []) {
      m.set(`plan-${f.id}`, `${f.name} floor plan`);
      for (const x of f.findings) {
        m.set(`inset-${x.id}`, `${x.reference} · key plan`); m.set(`detail-${x.id}`, `${x.reference} · close-up plan`);
        x.photos.forEach((ph, i) => m.set(`photo-${ph.id}`, `${x.reference} “${x.title}” · Photo ${i + 1}${ph.caption ? ` (${ph.caption})` : ''} · ${f.name}`));
      }
    }
    return m;
  }, [model]);
  const [reloads, setReloads] = useState(0);
  const tryAgain = async () => {
    try {
      const b = await repo.loadBundle(projectId);
      seen.current.clear(); setStatus({ loaded: 0, total: 0, failed: [] }); setSnaps({}); setInsets({}); setDetails({}); setBundle(b); setReloads((n) => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const removeBroken = async () => {
    const ids = status.failed.filter((f) => f.why === 'deleted' && f.key.startsWith('photo-')).map((f) => f.key.slice('photo-'.length));
    try { for (const id of ids) await repo.deletePhoto(id); await tryAgain(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const goTo = (key: string) => {
    const el = document.querySelector<HTMLElement>(`[data-image-key="${key}"]`);
    if (!el) return;
    // images above may still be loading and push it down: re-aim a few times while the page settles
    for (const ms of [0, 250, 700, 1500]) setTimeout(() => el.scrollIntoView({ block: 'center' }), ms);
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  };
  const complete = !!model && fontsReady && status.loaded >= total && status.failed.length === 0;
  const keyedUrls = useRef(new Map<string, string>());
  useEffect(() => () => { keyedUrls.current.forEach((u) => URL.revokeObjectURL(u)); }, []);

  if (error) return <div className="page"><main className="content"><p className="error">{error}</p><a href="#/">Back to projects</a></main></div>;
  if (!bundle || !model) return <div className="page"><main className="content"><p role="status">Preparing report…</p></main></div>;
  const p = bundle.project;
  const logo = coverLogo(p, creator);
  const photoLoader = (assetId: string) => async () => { const a = assets.get(assetId); if (!a) throw new Error('deleted'); return bundle.blobs.get(a.displayBlobId); };

  return (
    <div className="report-page">
      <div className="report-toolbar no-print">
        <button onClick={() => go(`/p/${projectId}`)}>← Back to inspection</button>
        <SaveIndicator />
        <span className="spacer" />
        <span className="small" role="status" data-testid="report-status">
          {status.failed.length ? `Report incomplete: ${status.failed.length} item(s) failed to render` : complete ? 'Ready to print' : `Preparing images (${Math.min(status.loaded, total)}/${total})…`}
        </span>
        <span className="report-types small" role="group" aria-label="Defect types to include">
          {DEFECT_FLAGS.map((d) => (
            <label key={d.key} className="inline"><input type="checkbox" checked={opts.types.includes(d.key)}
              onChange={(e) => setOpts({ ...opts, types: DEFECT_FLAGS.map((x) => x.key).filter((k) => (k === d.key ? e.target.checked : opts.types.includes(k))) })} /> {d.label}</label>
          ))}
        </span>
        <label className="inline small report-scope">Include
          <select aria-label="Items to include" value={opts.scope} onChange={(e) => setOpts({ ...opts, scope: e.target.value as ReportScope })}>
            {REPORT_SCOPES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </label>
        <button onClick={() => downloadBlob(new Blob([buildCsv(model)], { type: 'text/csv;charset=utf-8' }), `${p.name.replace(/[^\w.-]+/g, '_')}-findings${coverage.slug ? `-${coverage.slug}` : ''}.csv`)}>Export findings CSV</button>
        <button className="primary" disabled={!complete || inHostFrame()} onClick={() => window.print()} title={inHostFrame() ? 'Printing is not available in this hosted preview' : 'Opens the print dialog — choose “Save as PDF”'}>Print / Save as PDF</button>
        {inHostFrame() && <span className="small muted">Printing is unavailable in this hosted preview — run the app locally to save a PDF.</span>}
      </div>
      {status.failed.length > 0 && (
        <div className="banner warn no-print report-failures" role="alert" data-testid="report-failures">
          <p><strong>This report is incomplete and should not be issued.</strong> {status.failed.length === 1 ? 'One image' : `${status.failed.length} images`} could not be shown:</p>
          <ul>
            {status.failed.slice(0, 8).map((f) => (
              <li key={f.key}>
                <b>{imageNames.get(f.key) ?? f.key}</b>
                {f.why === 'missing' && <span> — its file is not on this device yet (it may still be downloading from the cloud).</span>}
                {f.why === 'unreadable' && <span> — the file could not be read by this browser (it may be damaged).</span>}
                {f.why === 'deleted' && <span> — this photo was deleted, but a link to it was left on the finding.</span>}
                {imageNames.has(f.key) && <button className="link" onClick={() => goTo(f.key)}>Go to it</button>}
              </li>
            ))}
            {status.failed.length > 8 && <li>…and {status.failed.length - 8} more.</li>}
          </ul>
          {status.failed.some((f) => f.why === 'deleted') && (
            <p className="small"><button className="primary" onClick={() => void removeBroken()}>Remove the broken photo link{status.failed.filter((f) => f.why === 'deleted').length === 1 ? '' : 's'}</button> — the finding keeps its other photos.</p>
          )}
          {status.failed.some((f) => f.why !== 'deleted') && <p className="small">
            {status.failed.some((f) => f.why === 'missing')
              ? <>Check the status in the top bar of the inspection says <b>Synced</b> (tap <b>Sync now</b> if it offers), then </>
              : <>Re-open the finding and replace the photo if it looks wrong, then </>}
            <button onClick={() => void tryAgain()}>Try again</button>
          </p>}
        </div>
      )}
      <article className="report" data-testid="report" key={`${optsKey}:${reloads}`}>
        <header className="cover">
          <CoverHeading title={reportTitleOf(p)} name={p.name} logo={logo} />
          {coverage.heading && <p className="cover-coverage" data-testid="report-coverage">{coverage.heading}</p>}
          <dl className="meta">
            <dt>Reference</dt><dd>{p.reference || '—'}</dd>
            <dt>Property / site</dt><dd>{p.siteName || '—'}</dd>
            <dt>Address</dt><dd>{p.address || '—'}</dd>
            <dt>Client</dt><dd>{p.client || '—'}</dd>
            <dt>Inspector</dt><dd>{p.inspector || '—'}</dd>
            <dt>Inspection date</dt><dd>{p.inspectionDate}</dd>
            {(coverage.heading || coverage.scope) && <><dt>Report covers</dt><dd data-testid="report-scope">{[coverage.heading, coverage.scope].filter(Boolean).join(' · ')} · as at {shortDate(new Date().toISOString())}</dd></>}
          </dl>
          {p.isSample && <p className="sample-note">SAMPLE DATA — invented drawings and findings for demonstration only.</p>}
        </header>

        <ExecutiveSummary model={model} project={p} />

        {p.notes.trim() && (
          <section>
            <h2>Project notes</h2>
            <p className="prewrap">{p.notes}</p>
          </section>
        )}

        <section>
          <h2>Floor plans</h2>
          {model.floors.map((f) => (
            <figure key={f.id} className="plan-figure">
              <figcaption><h3>{f.name}</h3></figcaption>
              {!f.hasPlan ? <p className="not-imported">Floor plan not imported — this floor was not recorded.</p> : (
                <>
                  <SnapImg blob={snaps[f.id]} alt={`${f.name} plan with ${f.findings.length} numbered pin(s)`} id={`plan-${f.id}`} track={track} keyed={keyedUrls.current} />
                  {f.findings.length === 0 ? <p>No findings recorded.</p> : (
                    <ol className="legend">{f.findings.map((x) => <li key={x.id} value={referenceNumber(x.reference)}><strong>{x.reference}</strong> {x.title}{x.locationNeedsReview ? ' ⚠ location needs review' : ''}</li>)}</ol>
                  )}
                </>
              )}
            </figure>
          ))}
        </section>

        <section>
          <h2 className="findings-title">Findings <small>Positions are indicative on the supplied drawings, not surveyed measurements.</small></h2>
          {model.total === 0 && <p>No findings recorded.</p>}
          {model.floors.filter((f) => f.findings.length).map((f) => (
            <div key={f.id} className="floor-findings">
              <h3 className="floor-head">{f.name}</h3>
              {f.findings.map((x) => <FindingBlock key={x.id} x={x} inset={insets[x.id]} detail={details[x.id]} track={track} photoLoader={photoLoader} keyed={keyedUrls.current} assets={assets} />)}
            </div>
          ))}
        </section>
      </article>
    </div>
  );
}

function SnapImg({ blob, alt, id, track, keyed, className }: { blob?: Blob; alt: string; id: string; track: Track; keyed: Map<string, string>; className?: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) return;
    const u = URL.createObjectURL(blob); keyed.set(id, u); setUrl(u);
    return () => { URL.revokeObjectURL(u); keyed.delete(id); };
  }, [blob, id, keyed]);
  if (!url) return <div className={`report-img-placeholder ${className ?? ''}`}>Rendering…</div>;
  return <img className={className ?? 'plan-img'} src={url} alt={alt} decoding="sync" onLoad={() => track(true, id)} onError={() => track(false, id)} />;
}


/** The page a client reads first: the inspector's summary and the findings per floor and per category. */
function ExecutiveSummary({ model, project }: { model: ReportModel; project: Project }) {
  const written = project.summary?.trim();
  const text = written || draftSummary(model, project);
  const photos = model.floors.reduce((n, f) => n + f.findings.reduce((m, x) => m + x.photos.length, 0), 0);
  return (
    <section className="exec" data-testid="exec-summary">
      <h2 className="findings-title">Summary <small>{model.total} findings · {model.floors.filter((f) => f.hasPlan).length} floors · {photos} photos</small></h2>
      <p className="prewrap exec-text" data-testid="exec-text">{text}</p>
      {!written && <p className="small muted exec-auto">Summary generated automatically from the recorded findings. The inspector can edit it under Project details.</p>}
      <div className="summary-grid">
        <table><caption>By floor</caption><tbody>{model.byFloor.map((r) => <tr key={r.floor}><th scope="row">{r.floor}</th><td>{r.count}</td></tr>)}<tr className="total"><th scope="row">Total</th><td>{model.total}</td></tr></tbody></table>
        <table><caption>By category</caption><tbody>{model.byCategory.length ? model.byCategory.map((r) => <tr key={r.category}><th scope="row">{r.category}</th><td>{r.count}</td></tr>) : <tr><td colSpan={2}>None</td></tr>}</tbody></table>
      </div>
      {model.needsReview.length > 0 && (
        <div className="warn-box" data-testid="report-review-warning">
          <strong>Location review required for {model.needsReview.length} finding(s)</strong> — the floor plan was replaced after the pin was placed: {model.needsReview.map((f) => f.reference).join(', ')}.
        </div>
      )}
    </section>
  );
}

/** The floor's reference prefix (G-001 → G, L1-004 → L1); for older references, from the floor name. */
const floorBadge = (reference: string, name: string) => {
  const prefix = referencePrefix(reference);
  if (prefix && prefix !== 'D') return prefix.toUpperCase().slice(0, 5);
  const m = /^level\s*(\S+)/i.exec(name.trim());
  if (m) return `L${m[1]}`.slice(0, 4).toUpperCase();
  if (/^ground/i.test(name.trim())) return 'G';
  return name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 3).toUpperCase() || '—';
};

/**
 * Split photos into rows of a grid with `tracks` columns, each photo taking `spanOf` of them.
 * The first rows stay with the finding; later rows follow under a "continued" strip so a long set can flow to the next page.
 */
function photoRows<T>(photos: T[], tracks: number, spanOf: (ph: T) => number): T[][] {
  const rows: T[][] = [];
  let row: T[] = [], used = 0;
  for (const ph of photos) {
    const span = spanOf(ph);
    if (used + span > tracks) { rows.push(row); row = []; used = 0; }
    row.push(ph); used += span;
  }
  if (row.length) rows.push(row);
  return rows;
}

function FindingBlock({ x, inset, detail, track, photoLoader, keyed, assets }: { x: ReportFinding; inset?: Blob; detail?: Blob; track: Track; photoLoader: (assetId: string) => () => Promise<Blob | undefined>; keyed: Map<string, string>; assets: Map<string, Asset> }) {
  const photos = x.photos.map((ph, i) => {
    const a = assets.get(ph.assetId);
    return { ...ph, n: i + 1, landscape: !a || a.width >= a.height };
  });
  const sideSpan = (ph: (typeof photos)[number]) => (ph.landscape || photos.length === 1 ? 2 : 1);
  // Beside the plans: two photo tracks (landscape spans both, portrait one), at most two rows; the rest follow full width.
  const sideRows = photoRows(photos, 2, (ph) => sideSpan(ph));
  const firstRow = sideRows.slice(0, 2).flat();
  const moreRows = photoRows(sideRows.slice(2).flat(), 6, (ph) => (ph.landscape ? 3 : 2));
  const photoFig = (ph: (typeof photos)[number], span: number) => (
    <figure key={ph.id} className={`report-photo ${ph.landscape ? 'l' : 'p'}`} style={{ gridColumn: `span ${span}` }} data-image-key={`photo-${ph.id}`}>
      <ReportImage id={`photo-${ph.id}`} load={photoLoader(ph.assetId)} alt={ph.caption || `${x.reference} photo ${ph.n}`} track={track} className="report-photo-img" />
      <figcaption><b>{x.reference} · Photo {ph.n}</b>{ph.caption ? ` — ${ph.caption}` : ''}</figcaption>
    </figure>
  );
  const corners = <><i className="tl" /><i className="tr" /><i className="bl" /><i className="br" /></>;
  return (
    <>
      <article className="finding-block bp" data-testid="report-finding">
        {corners}
        <div className="finding-lead">
          <header className={`f-head${x.defects.length || x.completed ? ' has-tags' : ''}`}>
            <div className="f-ref">{x.reference}</div>
            <div className="f-title">{x.title}</div>
            <div className="f-labels">
              <span className="lbl"><span className="sw" style={{ background: x.categoryColour }} aria-hidden="true" /><b>{x.categoryName}</b></span>
              <span className="lbl"><span className="k">Floor</span><b>{x.floorName}</b></span>
            </div>
            {(x.defects.length > 0 || x.completed) && (
              <div className="f-labels f-tags" data-testid="defect-tags">
                {x.defects.map((d) => <span key={d} className="lbl defect"><b>{d}</b></span>)}
                {x.completed && <span className="lbl done" data-testid="completed-tag">✓ <b>Completed</b>{x.completedAt && <span className="k">{shortDate(x.completedAt)}</span>}</span>}
              </div>
            )}
          </header>
          {x.locationNeedsReview && (
            <div className="f-warn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>Location needs review <span>— the floor plan was replaced after this pin was placed.</span></div>
          )}
          <div className="f-body">
            <div className="f-main">
              <div className="f-text">
                {x.locationNotes && <p className="loc"><b>Location</b><span className="prewrap">{x.locationNotes}</span></p>}
                {x.description ? <p className="desc prewrap">{x.description}</p> : <p className="none">No description recorded.</p>}
              </div>
              {firstRow.length > 0 && <div className="f-photos side">{firstRow.map((ph) => photoFig(ph, sideSpan(ph)))}</div>}
            </div>
            <div className="f-plans">
              <figure className="plan-x">
                <div className="plan-frame">
                  <SnapImg blob={inset} alt={`Key plan for ${x.reference}`} id={`inset-${x.id}`} track={track} keyed={keyed} className="inset-img" />
                  <span className="floor-badge">{floorBadge(x.reference, x.floorName)}</span>
                </div>
                <figcaption className="plan-cap"><span><b>Key plan</b> · {x.floorName}</span><span>Not to scale</span></figcaption>
              </figure>
              <figure className="plan-x">
                <div className="plan-frame">
                  <SnapImg blob={detail} alt={`Close-up plan for ${x.reference}`} id={`detail-${x.id}`} track={track} keyed={keyed} className="inset-img" />
                </div>
                <figcaption className="plan-cap"><span><b>Close-up</b> · dashed area on the key plan</span><span>Not to scale</span></figcaption>
              </figure>
            </div>
          </div>
        </div>
      </article>
      {moreRows.length > 0 && (
        <article className="finding-block bp finding-cont">
          {corners}
          <header className="f-cont">
            <div className="f-ref">{x.reference}</div>
            <div className="f-title">{x.title}</div>
            <em>photos continued</em>
          </header>
          <div className="f-photos">{moreRows.flat().map((ph) => photoFig(ph, ph.landscape ? 3 : 2))}</div>
        </article>
      )}
    </>
  );
}
