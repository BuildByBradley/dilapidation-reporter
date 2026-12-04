export type Severity = 'not_assessed' | 'minor' | 'moderate' | 'major';
export const SEVERITIES: { value: Severity; label: string }[] = [
  { value: 'not_assessed', label: 'Not assessed' },
  { value: 'minor', label: 'Minor' },
  { value: 'moderate', label: 'Moderate' },
  { value: 'major', label: 'Major' },
];
export const severityLabel = (s: Severity) => SEVERITIES.find((x) => x.value === s)?.label ?? s;

export type Project = {
  id: string; name: string; siteName: string; address: string;
  client: string; inspector: string; inspectionDate: string;
  reference: string; notes: string; nextFindingNumber: number;
  /** Executive summary written by the inspector (shown on the report's first pages). */
  summary?: string;
  /** Heading on the report cover (e.g. "Works Completion List"). Empty: DEFAULT_REPORT_TITLE. */
  reportTitle?: string;
  /** Company logo for the report cover (PNG data URL, trimmed to its ink). Empty: practice logo rules apply. */
  logo?: string;
  /** Email of the account that created the project (decides whether the practice logo goes on its report). */
  createdBy?: string;
  isSample?: boolean;
  createdAt: string; updatedAt: string;
};
export type Floor = {
  id: string; projectId: string; name: string; order: number;
  planAssetId?: string; displayWidth: number;
  sourcePage?: number; createdAt: string; updatedAt: string;
  /** Prefix of this floor's finding references (G-001, L1-001, Roof-001). Empty: taken from the floor name. */
  code?: string;
  /** Next finding number on this floor, for references starting `numberedAs` (a new prefix starts again at 1). */
  nextFindingNumber?: number; numberedAs?: string;
  /** Left out of the report (its plan page, findings, summary counts and CSV). Absent/false: included. */
  excludeFromReport?: boolean;
};
export type Finding = {
  id: string; projectId: string; floorId: string; reference: string;
  u: number; v: number; categoryId: string; severity: Severity;
  title: string; description: string; locationNotes: string;
  locationNeedsReview: boolean; createdAt: string; updatedAt: string;
  /**
   * Linked wording (like a SketchUp component): findings sharing this id share one description, so editing it on
   * one changes it on all of them. Absent: the description is this finding's own.
   */
  descriptionLinkId?: string;
  /** Linked title, the same way. */
  titleLinkId?: string;
  /** Defect type flags, independent of severity (either, both or neither). */
  incomplete?: boolean; latentDefect?: boolean;
  /** Marked off as completed (rectified), and when. Absent/false: outstanding. */
  completed?: boolean; completedAt?: string;
};
/** Which findings a report or export covers. */
export type ReportScope = 'all' | 'outstanding' | 'completed';
export const REPORT_SCOPES: { value: ReportScope; label: string }[] = [
  { value: 'all', label: 'All items' }, { value: 'outstanding', label: 'Outstanding only' }, { value: 'completed', label: 'Completed only' },
];
/** A date as 4 Dec 2026 (ISO input). */
export const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
/** Defect type flags a finding can carry, in display order. */
export const DEFECT_FLAGS = [
  { key: 'incomplete', label: 'Incomplete' },
  { key: 'latentDefect', label: 'Latent defect' },
] as const;
export type DefectFlag = (typeof DEFECT_FLAGS)[number]['key'];
export const defectLabels = (f: Partial<Record<DefectFlag, boolean>>) => DEFECT_FLAGS.filter((d) => f[d.key]).map((d) => d.label);
export type Category = {
  id: string; projectId: string; name: string; colour: string;
  order: number; archived: boolean;
};
export type Photo = {
  id: string; findingId: string; projectId: string; assetId: string; caption: string;
  order: number; isCover: boolean; createdAt: string;
};
export type Asset = {
  id: string; projectId: string; kind: 'plan' | 'photo';
  filename: string; mime: string; width: number; height: number;
  originalBlobId: string; displayBlobId: string; thumbnailBlobId: string;
  reportBlobId?: string; orientation?: number; sizeBytes?: number;
  sourcePage?: number; sourceMime?: string; createdAt: string;
};
export type BlobRecord = { id: string; projectId: string; data: Blob };

export type ViewerMode =
  | { kind: 'overview3d' }
  | { kind: 'isolated3d'; floorId: string }
  | { kind: 'floor2d'; floorId: string };
export type InteractionMode =
  | { kind: 'navigate' }
  | { kind: 'placePin' }
  | { kind: 'relocatePin'; findingId: string };

export const DEFAULT_FLOOR_NAMES = ['Ground', 'Level 1', 'Level 2', 'Level 3', 'Level 4'];
export const FLOOR_COUNT = 5;
export const STARTER_CATEGORIES: { name: string; colour: string }[] = [
  { name: 'Cracks', colour: '#c0392b' },
  { name: 'Moisture / water damage', colour: '#1f77b4' },
  { name: 'Finishes', colour: '#8e44ad' },
  { name: 'Doors / windows', colour: '#d35400' },
  { name: 'Floors', colour: '#7f6000' },
  { name: 'Ceilings', colour: '#16807a' },
  { name: 'External works', colour: '#2e7d32' },
  { name: 'Other', colour: '#555555' },
];
export const LIMITS = {
  maxPlanBytes: 50 * 1024 * 1024,
  maxPlanMegapixels: 20,
  maxPhotoBytes: 20 * 1024 * 1024,
  /** Plans: as sharp as a phone can safely hold (MAX_CANVAS_PIXELS caps the area, e.g. ~4860×3440 for an A-size sheet). */
  planReportEdge: 6144,
  planViewerEdge: 3072,
  maxCanvasPixels: 16_000_000,
  photoReportEdge: 2560,
  /** Stored photo: long edge and JPEG quality. One image serves viewing, the report and sync (originals are not kept). */
  photoStoreEdge: 1920,
  photoStoreQuality: 0.75,
  storageBudgetBytes: 1024 * 1024 * 1024,
  typicalPhotoBytes: 350 * 1024,
  thumbEdge: 256,
  maxBackupExpandedBytes: 1024 * 1024 * 1024,
  pdfPreviewPageLimit: 60,
};
export const BACKUP_VERSION = 1;

/** Report cover heading when a project has not set its own. */
export const DEFAULT_REPORT_TITLE = 'Conditioning Report';
/** Suggestions offered in the Report title box (any text can be typed). */
export const REPORT_TITLE_SUGGESTIONS = ['Conditioning Report', 'Dilapidation Report', 'Works Completion List', 'Practical Completion List', 'Snag List', 'Final Completion List'];
export const reportTitleOf = (p: { reportTitle?: string }) => p.reportTitle?.trim() || DEFAULT_REPORT_TITLE;
