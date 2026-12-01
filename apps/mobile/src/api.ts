import type { WorkPackageDetail, WorkPackageList } from './maintenance/types';
import type { AssignPackageBody, AssignRouting, MaintenanceBoard } from './maintenance/board';
import * as FileSystem from 'expo-file-system/legacy';
import { isForceOffline, isNetworkOffline } from './networkStatus';
import {
  Asset,
  AssetDetailResponse,
  AssetInspectionHistoryItem,
  AssetType,
  ChecklistTemplate,
  ActiveEmergenciesResponse,
  CreateChecklistTemplateInput,
  CreateAssetInput,
  DailyTeamActivity,
  DashboardData,
  DefectAssignmentOptions,
  DefectDetail,
  DefectEvidenceImage,
  DefectEvidenceImageUploadInput,
  DefectResolutionOutcome,
  DefectListItem,
  DefectStatus,
  EffectiveCapability,
  InspectionImage,
  InspectionImageUploadInput,
  InspectionDetail,
  InspectionFormResponse,
  LoginResponse,
  Mainhead,
  OperationMode,
  OperationalSession,
  OperationalSessionAssignedAsset,
  OperationalSessionFilters,
  OperationalScope,
  SaveInspectionItemResultInput,
  SaveInspectionResultItemInput,
  SessionKind,
  SessionUser,
  SiteVisit,
  SiteVisitImage,
  SiteVisitImageUploadInput,
  SiteVisitAssetLink,
  Team,
  Substation,
  UpdateChecklistTemplateInput,
  UpdateAssetInput,
  AssetDeleteResult,
  SiteVisitDeletePreview,
  SiteVisitDeleteResult,
  PencawangDeletePreview,
  PencawangDeleteResult,
  DailyUserActivity,
  CrewPerformance,
} from './types';

// Default to PROD so a build that somehow misses EXPO_PUBLIC_API_BASE_URL still
// reaches the real API in the field instead of silently hitting a dead LAN dev
// IP (which surfaces to the crew as "Network request failed"). Dev builds keep
// the LAN IP.
const DEFAULT_API_BASE_URL = __DEV__
  ? 'http://10.149.246.224:3000/api/v1'
  : 'https://api.ascure.com.my/api/v1';
const NETWORK_ERROR_LOG_THROTTLE_MS = 30000;
// Hard ceiling on a single JSON request so a slow/hung backend can't leave a
// screen spinning forever.
const REQUEST_TIMEOUT_MS = 20000;
// When NetInfo already believes we're offline, don't wait the full ceiling — a
// weak-signal request that's going to fail should fail FAST so the caller can
// fall back to cache / the write-queue instead of hanging the workflow.
const OFFLINE_FAST_TIMEOUT_MS = 6000;
// Photo/media uploads (FileSystem.uploadAsync) get their own longer ceiling —
// they're larger than JSON but must still never hang forever on a half-open
// connection (the "image loading after capture" field pain).
const UPLOAD_TIMEOUT_MS = 45000;

const networkErrorLogTimes = new Map<string, number>();

// The base URL is used verbatim as `${API_BASE_URL}${path}`, so it must include
// the `/api/v1` root. Normalize the bake so EXPO_PUBLIC_API_BASE_URL set to
// either `https://api.ascure.com.my` or `https://api.ascure.com.my/api/v1`
// resolves the same — otherwise a bare-origin bake hits `/auth/login` and the
// API 404s ("Cannot POST /auth/login"). Mirrors the admin-web logic.
const RAW_API_BASE = (
  process.env.EXPO_PUBLIC_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL
).replace(/\/+$/, '');

export const API_BASE_URL = RAW_API_BASE.endsWith('/api/v1')
  ? RAW_API_BASE
  : `${RAW_API_BASE}/api/v1`;

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  body?: unknown;
};

export class ApiError extends Error {
  status: number;
  payload: unknown;

  constructor(message: string, status: number, payload: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

export function isEndpointUnavailableError(error: unknown) {
  return error instanceof ApiError && (error.status === 404 || error.status === 405);
}

async function request<T>(path: string, options: RequestOptions = {}) {
  const method = options.method ?? 'GET';
  const url = `${API_BASE_URL}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  // FAIL FAST: the user chose "Work Offline" — don't even attempt the network
  // (which would hang until the timeout on a dead connection). Surface the same
  // status-0 error a real network failure produces, so callers fall back to
  // cache / the offline write-queue instantly. AUTH endpoints are exempt:
  // login / identity must ALWAYS be attemptable, else a persisted Work-Offline
  // setting could trap the login screen (which has no toggle to turn it off).
  if (isForceOffline() && !path.startsWith('/auth/')) {
    throw new ApiError(
      `Working offline — "${method} ${path}" was not sent. It will run when you turn Work Offline off / regain signal.`,
      0,
      null,
    );
  }

  console.log('[API REQUEST]', { url, method });

  const controller = new AbortController();
  // When NetInfo already thinks we're offline, use the short ceiling so a doomed
  // request fails fast instead of hanging the screen for the full 20s.
  const timeoutMs = isNetworkOffline() ? OFFLINE_FAST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;

  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    logNetworkError({ url, method, error });
    // fetch rejected at the network layer (TypeError "Network request failed")
    // or we aborted on timeout. Surface a clearer, actionable ApiError (status 0
    // = couldn't reach the server) so the crew can tell this apart from a real
    // server error, and so callers can detect it via `status === 0`.
    const timedOut = error instanceof Error && error.name === 'AbortError';
    throw new ApiError(
      timedOut
        ? `Request timed out reaching the ASCURE server (${API_BASE_URL}). Check your connection and try again.`
        : `Could not reach the ASCURE server (${API_BASE_URL}). Check your internet / Wi-Fi captive portal / VPN and try again.`,
      0,
      error,
    );
  } finally {
    clearTimeout(timeout);
  }

  const rawText = await response.text();
  const payload = tryParsePayload(rawText);

  console.log('[API RESPONSE]', {
    url,
    method,
    status: response.status,
    payload,
  });

  if (!response.ok) {
    throw new ApiError(extractErrorMessage(payload, response.status), response.status, payload);
  }

  return payload as T;
}

function logNetworkError({
  url,
  method,
  error,
}: {
  url: string;
  method: string;
  error: unknown;
}) {
  const key = `${method} ${url}`;
  const now = Date.now();
  const previousLogTime = networkErrorLogTimes.get(key) ?? 0;

  if (now - previousLogTime < NETWORK_ERROR_LOG_THROTTLE_MS) {
    return;
  }

  networkErrorLogTimes.set(key, now);
  console.warn('[API NETWORK ERROR]', {
    url,
    method,
    error,
  });
}

function tryParsePayload(rawText: string) {
  if (!rawText) {
    return null;
  }

  try {
    return JSON.parse(rawText);
  } catch {
    return rawText;
  }
}

function extractErrorMessage(payload: unknown, status: number): string {
  if (typeof payload === 'string' && payload.trim()) {
    return payload;
  }

  if (Array.isArray(payload)) {
    const items = payload
      .map((entry) => (typeof entry === 'string' ? entry : ''))
      .filter(Boolean);

    if (items.length > 0) {
      return items.join('\n');
    }
  }

  if (payload && typeof payload === 'object') {
    const message = 'message' in payload ? (payload as { message?: unknown }).message : undefined;
    const error = 'error' in payload ? (payload as { error?: unknown }).error : undefined;
    const missingItems =
      'missingItems' in payload ? (payload as { missingItems?: unknown }).missingItems : undefined;

    if (typeof message === 'string' && message.trim()) {
      return appendMissingItems(message, missingItems);
    }

    if (Array.isArray(message)) {
      const collected = message
        .map((entry) => (typeof entry === 'string' ? entry : ''))
        .filter(Boolean)
        .join('\n');

      if (collected) {
        return collected;
      }
    }

    if (message && typeof message === 'object') {
      return extractErrorMessage(message, status);
    }

    if (typeof error === 'string' && error.trim()) {
      return appendMissingItems(error, missingItems);
    }
  }

  if (status === 401) {
    return 'Authentication failed. Please sign in again.';
  }

  return `Request failed with status ${status}.`;
}

function appendMissingItems(baseMessage: string, missingItems: unknown) {
  if (!Array.isArray(missingItems) || missingItems.length === 0) {
    return baseMessage;
  }

  const labels = missingItems
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return '';
      }

      const label = 'label' in item ? item.label : undefined;
      const key = 'key' in item ? item.key : undefined;

      if (typeof label === 'string' && label.trim()) {
        return label.trim();
      }

      if (typeof key === 'string' && key.trim()) {
        return key.trim();
      }

      return '';
    })
    .filter(Boolean);

  if (labels.length === 0) {
    return baseMessage;
  }

  return `${baseMessage}\nMissing: ${labels.join(', ')}`;
}

function buildQueryString(
  params: Partial<Record<keyof OperationalSessionFilters, string | undefined | null>>,
) {
  const query = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (value) {
      query.set(key, value);
    }
  });

  const serialized = query.toString();

  return serialized ? `?${serialized}` : '';
}

export const api = {
  login(email: string, password: string) {
    return request<LoginResponse>('/auth/login', {
      method: 'POST',
      // Identify as the mobile app so the API issues a single-device, 30-day
      // ("always logged in") session and signs any previously logged-in phone
      // out of this account.
      body: { email, password, client: 'mobile' },
    });
  },

  getMe(token: string) {
    return request<SessionUser>('/auth/me', { token });
  },

  changePassword(token: string, currentPassword: string, newPassword: string) {
    return request<SessionUser>('/auth/change-password', {
      method: 'PATCH',
      token,
      body: { currentPassword, newPassword },
    });
  },

  getTeams(token: string) {
    return request<Team[]>('/users/me/teams', { token });
  },

  getSubstations(token: string) {
    return request<Substation[]>('/substations', { token });
  },

  async getMainheads(token: string) {
    try {
      return await request<Mainhead[]>('/users/me/mainheads', { token });
    } catch (error) {
      if (isEndpointUnavailableError(error)) {
        return request<Mainhead[]>('/enterprise/mainheads?isActive=true', { token });
      }

      throw error;
    }
  },

  async getMyCapabilities(token: string): Promise<EffectiveCapability[]> {
    try {
      return await request<EffectiveCapability[]>('/users/me/capabilities', { token });
    } catch (error) {
      if (isEndpointUnavailableError(error)) {
        return [];
      }

      throw error;
    }
  },

  getActiveSiteVisits(token: string) {
    return request<SiteVisit[]>('/site-visits?status=ACTIVE', { token });
  },

  getCompletedSiteVisits(token: string) {
    // Newest 25 only. Unbounded, an ADMIN/MANAGER account (tenant-scoped)
    // pulls the whole survey history — enough JSON to OOM a phone and to
    // overflow the single AsyncStorage cache row it lands in.
    return request<SiteVisit[]>('/site-visits?status=COMPLETED&limit=25', { token });
  },

  getOperationalSessions(token: string, filters: OperationalSessionFilters = {}) {
    return request<OperationalSession[]>(
      `/operational-sessions${buildQueryString(filters)}`,
      { token },
    );
  },

  getOperationalSession(token: string, sessionId: string) {
    return request<OperationalSession>(
      `/operational-sessions/${encodeURIComponent(sessionId)}`,
      { token },
    );
  },

  getSessionAssets(token: string, sessionId: string) {
    return request<OperationalSessionAssignedAsset[]>(
      `/operational-sessions/${encodeURIComponent(sessionId)}/assets`,
      { token },
    );
  },

  startOperationalSession(token: string, sessionId: string) {
    return request<OperationalSession>(
      `/operational-sessions/${encodeURIComponent(sessionId)}/start`,
      {
        method: 'POST',
        token,
      },
    );
  },

  submitOperationalSession(token: string, sessionId: string) {
    return request<OperationalSession>(
      `/operational-sessions/${encodeURIComponent(sessionId)}/submit`,
      {
        method: 'POST',
        token,
      },
    );
  },

  createSiteVisit(
    token: string,
    input: {
      teamId: string;
      substationId?: string;
      notes?: string;
      visitType?: SiteVisit['visitType'];
      operationMode?: OperationMode;
      operationalScope?: OperationalScope;
      sessionKind?: SessionKind;
      fromPencawangId?: string;
      toPencawangId?: string;
      toPencawangName?: string;
      toPencawangCode?: string;
      routeCode?: string;
      requiresQAQC?: boolean;
      reportingGroup?: string;
      mainheadId?: string;
      mainhead?: string;
      pencawangCode?: string;
      pencawangName?: string;
      functionalLocation?: string;
      checkInLatitude?: number;
      checkInLongitude?: number;
      checkInAccuracyMeters?: number;
      checkInCapturedAt?: string;
    },
  ) {
    return request<SiteVisit>('/site-visits', {
      method: 'POST',
      token,
      body: input,
    });
  },

  getSiteVisit(token: string, siteVisitId: string) {
    return request<SiteVisit>(`/site-visits/${siteVisitId}`, { token });
  },

  async joinSiteVisit(token: string, siteVisitId: string) {
    return request<SiteVisit>(`/site-visits/${siteVisitId}/join`, {
      method: 'POST',
      token,
    });
  },

  async reassignSiteVisit(
    token: string,
    siteVisitId: string,
    toTeamId: string,
    reason: string,
  ) {
    return request<SiteVisit>(`/site-visits/${siteVisitId}/reassign`, {
      method: 'POST',
      token,
      body: { toTeamId, reason },
    });
  },

  async getAllTeams(token: string) {
    return request<
      Array<{
        id: string;
        name?: string | null;
        code?: string | null;
        organizationId?: string | null;
      }>
    >('/teams', { token });
  },

  async getSiteVisitAssets(token: string, siteVisitId: string) {
    const response = await request<Array<SiteVisitAssetLink | Asset>>(
      `/site-visits/${siteVisitId}/assets`,
      { token },
    );

    return normalizeSiteVisitAssets(response);
  },

  async getAssetsForVisit(token: string, siteVisitId: string, substationId: string) {
    try {
      return await this.getSiteVisitAssets(token, siteVisitId);
    } catch (error) {
      if (isEndpointUnavailableError(error)) {
        return this.getAssets(token, substationId);
      }

      throw error;
    }
  },

  linkSiteVisitAsset(token: string, siteVisitId: string, assetId: string) {
    return request<SiteVisitAssetLink>(`/site-visits/${siteVisitId}/assets`, {
      method: 'POST',
      token,
      body: {
        assetId,
        source: 'MOBILE_VISIT_LIST',
      },
    });
  },

  completeSiteVisit(
    token: string,
    siteVisitId: string,
    input: { completedAt?: string; completionNotes?: string },
  ) {
    return request<SiteVisit>(`/site-visits/${siteVisitId}/complete`, {
      method: 'POST',
      token,
      body: input,
    });
  },

  getAssets(token: string, substationId: string) {
    const query = encodeURIComponent(substationId);

    return request<Asset[]>(`/assets?substation_id=${query}`, { token });
  },

  getAssetDetail(token: string, assetId: string) {
    return request<AssetDetailResponse>(`/assets/${assetId}`, { token });
  },

  getAssetInspections(token: string, assetId: string) {
    return request<AssetInspectionHistoryItem[]>(`/assets/${assetId}/inspections`, { token });
  },

  // Mint a public share link for one pole. The server decides the real expiry:
  // field roles (SUPERVISOR/TECHNICIAN) are capped at 7 days; the returned url
  // is the full public page, ready for the native share sheet. Online-only —
  // there is nothing sensible to queue, the recipient needs the link now.
  createAssetShareLink(token: string, assetId: string) {
    return request<{ token: string; expiresAt: string; url: string }>(
      `/share/asset/${encodeURIComponent(assetId)}`,
      { method: 'POST', token, body: {} },
    );
  },

  getAssetTypes(token: string) {
    return request<AssetType[]>('/asset-types', { token });
  },

  getChecklistTemplates(token: string) {
    return request<ChecklistTemplate[]>('/checklist-templates', { token });
  },

  getDashboard(token: string) {
    return request<DashboardData>('/dashboard', { token });
  },

  getDailyTeamActivity(token: string) {
    return request<DailyTeamActivity>('/dashboard/daily-team-activity', { token });
  },

  // Per-user output today — a manager's view of individual crew performance.
  getDailyUserActivity(token: string) {
    return request<DailyUserActivity>('/dashboard/daily-user-activity', { token });
  },

  // Per-user output for a period (default: this month) — the pay-monitoring view.
  getCrewPerformance(token: string, from?: string, to?: string) {
    const params: string[] = [];
    if (from) params.push(`from=${encodeURIComponent(from)}`);
    if (to) params.push(`to=${encodeURIComponent(to)}`);
    const qs = params.length ? `?${params.join('&')}` : '';
    return request<CrewPerformance>(`/reports/crew-performance${qs}`, { token });
  },

  getChecklistTemplateByAssetType(token: string, assetType: string) {
    return request<ChecklistTemplate>(
      `/checklist-templates/asset-type/${encodeURIComponent(assetType)}`,
      { token },
    );
  },

  resolveInspectionTemplate(
    token: string,
    input: {
      assetId?: string;
      assetTypeId?: string;
      assetType?: string;
      capabilityId?: string | null;
      siteVisitId?: string;
      operationalSessionId?: string | null;
      organizationId?: string | null;
      branchId?: string | null;
      mainheadId?: string | null;
    },
  ) {
    const query = new URLSearchParams();

    if (input.assetId) {
      query.set('assetId', input.assetId);
    }

    if (input.assetTypeId) {
      query.set('assetTypeId', input.assetTypeId);
    } else if (input.assetType) {
      query.set('assetType', input.assetType);
    }

    if (input.capabilityId) {
      query.set('capabilityId', input.capabilityId);
    }

    if (input.siteVisitId) {
      query.set('siteVisitId', input.siteVisitId);
    }

    if (input.operationalSessionId) {
      query.set('operationalSessionId', input.operationalSessionId);
    }

    if (input.organizationId) {
      query.set('organizationId', input.organizationId);
    }

    if (input.branchId) {
      query.set('branchId', input.branchId);
    }

    if (input.mainheadId) {
      query.set('mainheadId', input.mainheadId);
    }

    return request<ChecklistTemplate>(`/inspection-templates/resolve?${query.toString()}`, {
      token,
    });
  },

  createChecklistTemplate(token: string, input: CreateChecklistTemplateInput) {
    return request<ChecklistTemplate>('/checklist-templates', {
      method: 'POST',
      token,
      body: input,
    });
  },

  updateChecklistTemplate(token: string, templateId: string, input: UpdateChecklistTemplateInput) {
    return request<ChecklistTemplate>(`/checklist-templates/${templateId}`, {
      method: 'PATCH',
      token,
      body: input,
    });
  },

  getDefects(token: string) {
    // Newest 300 only. Unbounded, a tenant-scoped ADMIN/MANAGER account pulls
    // the whole tenant's defect history — the render of that list is what
    // OOM-crashed the admin phone (v2.0.3, Maintenance workspace).
    return request<DefectListItem[]>('/defects?limit=300', { token });
  },

  getActiveEmergencies(token: string) {
    return request<ActiveEmergenciesResponse>('/defects/active-emergencies', {
      token,
    });
  },

  getDefectDetail(token: string, defectId: string) {
    return request<DefectDetail>(`/defects/${defectId}`, { token });
  },

  claimDefect(token: string, defectId: string) {
    return request<DefectDetail>(`/defects/${defectId}/claim`, {
      method: 'PATCH',
      token,
    });
  },

  // Maintenance self-management (manager dispatch). The options endpoint is
  // ADMIN/MANAGER-gated server-side; non-managers get a 403.
  getDefectAssignmentOptions(token: string, defectId: string) {
    return request<DefectAssignmentOptions>(
      `/defects/${defectId}/assignment-options`,
      { token },
    );
  },

  assignDefect(
    token: string,
    defectId: string,
    input: { assignedToTeamId?: string | null; assignedToUserId?: string | null },
  ) {
    return request<DefectDetail>(`/defects/${defectId}/assignment`, {
      method: 'PATCH',
      token,
      body: {
        assignedToTeamId: input.assignedToTeamId ?? null,
        assignedToUserId: input.assignedToUserId ?? null,
      },
    });
  },

  delegateDefect(token: string, defectId: string, organizationId: string) {
    return request<DefectDetail>(`/defects/${defectId}/delegate`, {
      method: 'PATCH',
      token,
      body: { organizationId },
    });
  },

  updateDefectStatus(
    token: string,
    defectId: string,
    status: DefectStatus,
    actionRemark?: string | null,
  ) {
    const body: {
      status: DefectStatus;
      actionRemark?: string | null;
    } = { status };

    if (actionRemark !== undefined) {
      body.actionRemark = actionRemark;
    }

    return request<DefectDetail>(`/defects/${defectId}/status`, {
      method: 'PATCH',
      token,
      body,
    });
  },

  // Contractor maintenance mode (docs/PLAN-maintenance-flow.md §7.1).
  getMaintenanceWork(token: string) {
    return request<WorkPackageList>('/maintenance-work', { token });
  },

  getMaintenanceWorkPackage(token: string, siteVisitId: string) {
    return request<WorkPackageDetail>(`/maintenance-work/${siteVisitId}`, { token });
  },

  /** Plan §18 — the manager's progress board (same as the web's Maintenance Packages). */
  getMaintenanceBoard(token: string) {
    return request<MaintenanceBoard>('/maintenance-packages/board', { token });
  },

  /**
   * Plan §18 — give a Pencawang (or one work type of it) to a company / team.
   * Same body as the web. Send the existing dueDate + notes: the API clears them
   * on a Main Contractor assign that leaves them out.
   */
  assignMaintenancePackage(token: string, body: AssignPackageBody) {
    return request<{ siteVisitId: string; routing: AssignRouting }>('/maintenance-packages', {
      method: 'POST',
      token,
      body,
    });
  },

  /** Plan §13 — a Kejanggalan found during maintenance (not in the survey). */
  addMaintenanceFinding(
    token: string,
    siteVisitId: string,
    input: {
      assetId: string;
      /** A checklist item … */
      templateItemId?: string | null;
      optionValue?: string | null;
      /** … or free text ("Lain-lain") with its work type. */
      customLabel?: string | null;
      category?: string | null;
      note?: string | null;
      clientRef: string;
    },
  ) {
    return request<{ defectId: string; created: boolean }>(
      `/maintenance-work/${siteVisitId}/findings`,
      {
        method: 'POST',
        token,
        body: {
          assetId: input.assetId,
          ...(input.templateItemId ? { templateItemId: input.templateItemId } : {}),
          ...(input.customLabel ? { customLabel: input.customLabel } : {}),
          ...(input.category ? { category: input.category } : {}),
          ...(input.optionValue ? { optionValue: input.optionValue } : {}),
          ...(input.note ? { note: input.note } : {}),
          clientRef: input.clientRef,
        },
      },
    );
  },

  /** TNB feedback #1: replace the materials used on one Kejanggalan (whole list). */
  setDefectMaterials(
    token: string,
    defectId: string,
    items: Array<{ materialId: string; quantity: number }>,
  ) {
    return request<{ defectId: string; materials: unknown[] }>(
      `/maintenance-materials/defects/${defectId}`,
      { method: 'PUT', token, body: { items } },
    );
  },

  completeDefectMaintenance(
    token: string,
    defectId: string,
    input: {
      resolutionOutcome: DefectResolutionOutcome;
      maintenanceNotes?: string | null;
      /** Plan §20 (P2): the kind of repair done (Rentis type) + its note. */
      repairMethodId?: string | null;
      repairMethodNote?: string | null;
    },
  ) {
    return request<DefectDetail>(`/defects/${defectId}/maintenance-completion`, {
      method: 'PATCH',
      token,
      body: {
        resolutionOutcome: input.resolutionOutcome,
        maintenanceNotes: input.maintenanceNotes ?? null,
        completionRemarks: input.maintenanceNotes ?? null,
        ...(input.repairMethodId
          ? { repairMethodId: input.repairMethodId, repairMethodNote: input.repairMethodNote ?? null }
          : {}),
      },
    });
  },

  /** Plan §20 (P1): delete a repair photo (archived on the server) until TNB verifies. */
  deleteRepairEvidence(token: string, evidenceId: string) {
    return request<{ id: string; deleted: boolean }>(`/maintenance-work/evidence/${evidenceId}`, {
      method: 'DELETE',
      token,
    });
  },

  /** Manager: delete a Kejanggalan added by mistake during maintenance (never a survey one). */
  deleteFinding(token: string, defectId: string) {
    return request<{ id: string; deleted: boolean }>(`/maintenance-work/findings/${defectId}`, {
      method: 'DELETE',
      token,
    });
  },

  /** Plan §20 (P1): move a repair photo to another stage (fix a wrong Before / After). */
  relabelRepairEvidence(token: string, evidenceId: string, evidenceType: 'BEFORE' | 'DURING' | 'AFTER') {
    return request<{ id: string; evidenceType: string }>(`/maintenance-work/evidence/${evidenceId}`, {
      method: 'PATCH',
      token,
      body: { evidenceType },
    });
  },

  /** Plan §20 (P3): correct a pole's No Tiang Lama (logged on the server). */
  setPoleNoTiangLama(token: string, assetId: string, noTiangLama: string | null) {
    return request<{ assetId: string; noTiangLama: string | null; changed: boolean }>(
      `/maintenance-work/poles/${assetId}/no-tiang-lama`,
      { method: 'PATCH', token, body: { noTiangLama } },
    );
  },

  verifyDefectClosure(
    token: string,
    defectId: string,
    input?: { closureRemarks?: string | null },
  ) {
    return request<DefectDetail>(`/defects/${defectId}/closure-verification`, {
      method: 'PATCH',
      token,
      body: {
        closureRemarks: input?.closureRemarks ?? null,
        closureVerificationNotes: input?.closureRemarks ?? null,
      },
    });
  },

  uploadDefectEvidenceImage(
    token: string,
    defectId: string,
    photo: DefectEvidenceImageUploadInput,
  ) {
    return uploadDefectEvidenceImage(token, defectId, photo);
  },

  createAsset(token: string, input: CreateAssetInput) {
    return request<Asset>('/assets', {
      method: 'POST',
      token,
      body: input,
    });
  },

  /**
   * SAVT shared-pole link ("Tiang kongsi", docs/PLAN-savt-shared-poles.md):
   * joins an EXISTING pole to this route's visit, carrying THIS route's own
   * No. Tiang — the server creates the pole's membership on the route instead
   * of a duplicate asset. 409 = that No. Tiang is already taken on the route.
   */
  linkVisitAsset(
    token: string,
    siteVisitId: string,
    input: {
      assetId: string;
      savtNoTiang?: number;
      savtBranchSuffix?: string;
      source?: string;
      notes?: string;
    },
  ) {
    return request<unknown>(`/site-visits/${siteVisitId}/assets`, {
      method: 'POST',
      token,
      body: input,
    });
  },

  updateAsset(token: string, assetId: string, input: UpdateAssetInput) {
    return request<Asset>(`/assets/${assetId}`, {
      method: 'PUT',
      token,
      body: input,
    });
  },

  updateAssetStatus(token: string, assetId: string, input: { status: Asset['status'] }) {
    return request<Asset>(`/assets/${assetId}/status`, {
      method: 'PATCH',
      token,
      body: input,
    });
  },

  // Hard-delete a pole (tweak C) — wrong capture / not TNB-owned.
  deleteAsset(token: string, assetId: string) {
    return request<AssetDeleteResult>(`/assets/${assetId}`, {
      method: 'DELETE',
      token,
    });
  },

  deleteAssetsBulk(token: string, ids: string[]) {
    return request<AssetDeleteResult>('/assets/bulk-delete', {
      method: 'POST',
      token,
      body: { ids },
    });
  },

  // Manager/Admin hard-delete a whole Site Visit (cascades its inspections +
  // the poles it created, keeping any shared with another survey).
  previewDeleteSiteVisit(token: string, siteVisitId: string) {
    return request<SiteVisitDeletePreview>(
      `/site-visits/${siteVisitId}/delete-preview`,
      { token },
    );
  },

  deleteSiteVisit(token: string, siteVisitId: string) {
    return request<SiteVisitDeleteResult>(`/site-visits/${siteVisitId}`, {
      method: 'DELETE',
      token,
    });
  },

  // Manager/Admin cascade-delete a whole Pencawang (all its visits + poles +
  // feeders). The preview's `blocked` field explains when it can't proceed.
  previewDeletePencawang(token: string, substationId: string) {
    return request<PencawangDeletePreview>(
      `/substations/${substationId}/delete-preview`,
      { token },
    );
  },

  deletePencawangCascade(token: string, substationId: string) {
    return request<PencawangDeleteResult>(`/substations/${substationId}/cascade`, {
      method: 'DELETE',
      token,
    });
  },

  // Correct a started visit's details (wrong Pencawang label / mainhead / GPS).
  // Server gates by lifecycle + role; only the sent fields change.
  updateSiteVisit(
    token: string,
    siteVisitId: string,
    input: {
      mainhead?: string;
      pencawangCode?: string;
      pencawangName?: string;
      functionalLocation?: string;
      notes?: string;
      substationId?: string;
      checkInLatitude?: number;
      checkInLongitude?: number;
      checkInAccuracyMeters?: number | null;
      checkInCapturedAt?: string;
    },
  ) {
    return request<SiteVisit>(`/site-visits/${siteVisitId}`, {
      method: 'PATCH',
      token,
      body: input,
    });
  },

  createInspection(
    token: string,
    input: {
      siteVisitId: string;
      assetId: string;
      operationalSessionId?: string | null;
      inspectionCycle: number;
      operationMode?: OperationMode;
      operationalScope?: OperationalScope;
      requiresQAQC?: boolean;
      reportingGroup?: string;
    },
  ) {
    return request<{ id: string }>('/inspections', {
      method: 'POST',
      token,
      body: input,
    });
  },

  getInspectionForm(token: string, inspectionId: string) {
    return request<InspectionFormResponse>(`/inspections/${inspectionId}/form`, { token });
  },

  getInspectionDetail(token: string, inspectionId: string) {
    return request<InspectionDetail>(`/inspections/${inspectionId}`, { token });
  },

  saveInspectionResults(
    token: string,
    inspectionId: string,
    input: {
      items?: SaveInspectionItemResultInput[];
      results?: SaveInspectionResultItemInput[];
    },
  ) {
    return request<InspectionFormResponse>(`/inspections/${inspectionId}/results`, {
      method: 'PUT',
      token,
      body: input,
    });
  },

  uploadInspectionImage(token: string, inspectionId: string, photo: InspectionImageUploadInput) {
    return uploadInspectionImage(token, inspectionId, photo);
  },

  deleteInspectionImage(token: string, inspectionId: string, imageId: string) {
    return request<{ id: string; deleted: boolean }>(
      `/inspections/${inspectionId}/images/${imageId}`,
      { method: 'DELETE', token },
    );
  },

  uploadSiteVisitImage(token: string, siteVisitId: string, photo: SiteVisitImageUploadInput) {
    return uploadSiteVisitImage(token, siteVisitId, photo);
  },

  submitInspection(token: string, inspectionId: string) {
    return request(`/inspections/${inspectionId}/submit`, {
      method: 'POST',
      token,
    });
  },

  // Re-open a submitted inspection for correction (tweak B). Returns the form,
  // now back in DRAFT so the checklist is editable again.
  amendInspection(token: string, inspectionId: string) {
    return request<InspectionFormResponse>(`/inspections/${inspectionId}/amend`, {
      method: 'POST',
      token,
    });
  },

  /**
   * Per-pole emergency (Option 1 — instant). Reports a dangerous condition on the
   * pole right away, independent of completing/submitting the checklist. Returns
   * the created emergency defect id so the caller can attach a photo / short clip.
   */
  declareEmergency(token: string, inspectionId: string, input: { note?: string }) {
    return request<{ defectId: string; inspectionItemResultId: string }>(
      `/inspections/${inspectionId}/declare-emergency`,
      { method: 'POST', token, body: input },
    );
  },

  /** Attach a photo OR short video to a defect (e.g. an emergency NCV clip). */
  uploadDefectEvidenceMedia(
    token: string,
    defectId: string,
    media: DefectEvidenceMediaUploadInput,
  ) {
    return uploadDefectEvidenceMedia(token, defectId, media);
  },

  /**
   * Offline-sync heartbeat (ADR 0002 §4): report how many mutations are still
   * queued locally so the server can gate reassignment of this team's work
   * until the device has flushed. Best-effort — callers ignore failures.
   */
  reportSyncState(token: string, pendingMutationCount: number) {
    return request('/sync/heartbeat', {
      method: 'POST',
      token,
      body: { pendingMutationCount },
    });
  },
};

function normalizeSiteVisitAssets(entries: Array<SiteVisitAssetLink | Asset>) {
  return entries
    .map((entry) => {
      if (entry && typeof entry === 'object' && 'asset' in entry) {
        return entry.asset;
      }

      return entry as Asset;
    })
    .filter(Boolean);
}

/**
 * Multipart upload with a HARD TIMEOUT. FileSystem.uploadAsync has no timeout, so
 * on a half-open / dead connection it hangs forever — the root cause of "image
 * loading stuck after capture" and of a single photo wedging a whole sync flush.
 * createUploadTask lets us cancel on a deadline and surface a status-0 (retryable)
 * ApiError so the queue retries later instead of blocking indefinitely.
 */
async function uploadWithTimeout(
  url: string,
  fileUri: string,
  options: FileSystem.FileSystemUploadOptions,
): Promise<FileSystem.FileSystemUploadResult> {
  if (isForceOffline()) {
    throw new ApiError('Working offline — upload deferred to the sync queue.', 0, null);
  }

  const task = FileSystem.createUploadTask(url, fileUri, options);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void task.cancelAsync().catch(() => undefined);
      reject(
        new ApiError(`Upload timed out reaching the ASCURE server (${API_BASE_URL}).`, 0, null),
      );
    }, UPLOAD_TIMEOUT_MS);
  });

  try {
    const result = await Promise.race([task.uploadAsync(), timeout]);
    if (!result) {
      throw new ApiError('Upload was cancelled or returned no result.', 0, null);
    }
    return result;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function uploadInspectionImage(
  token: string,
  inspectionId: string,
  photo: InspectionImageUploadInput,
) {
  const url = `${API_BASE_URL}/inspections/${inspectionId}/images`;
  const uploadFilename = createUploadFilename(photo.timestamp);
  const uploadUri = await createUploadFileUri(photo.uri, uploadFilename);
  const parameters = createUploadParameters(photo);

  console.log('[UPLOAD REQUEST]', {
    url,
    method: 'POST',
    fileUri: uploadUri,
    fieldName: 'file',
    parameters,
  });

  try {
    const response = await uploadWithTimeout(url, uploadUri, {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      fieldName: 'file',
      mimeType: 'image/jpeg',
      parameters,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const payload = tryParsePayload(response.body);

    console.log('[UPLOAD RESPONSE]', {
      url,
      method: 'POST',
      status: response.status,
      payload,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(extractErrorMessage(payload, response.status), response.status, payload);
    }

    return payload as InspectionImage;
  } catch (error) {
    logNetworkError({ url, method: 'POST upload', error });

    throw error;
  } finally {
    if (uploadUri !== photo.uri) {
      void FileSystem.deleteAsync(uploadUri, { idempotent: true }).catch(() => undefined);
    }
  }
}

async function uploadSiteVisitImage(
  token: string,
  siteVisitId: string,
  photo: SiteVisitImageUploadInput,
) {
  const url = `${API_BASE_URL}/site-visits/${siteVisitId}/images`;
  const uploadFilename = createUploadFilename(photo.timestamp ?? new Date().toISOString());
  const uploadUri = await createUploadFileUri(photo.uri, uploadFilename);

  console.log('[UPLOAD REQUEST]', {
    url,
    method: 'POST',
    fileUri: uploadUri,
    fieldName: 'file',
  });

  try {
    const response = await uploadWithTimeout(url, uploadUri, {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      fieldName: 'file',
      mimeType: 'image/jpeg',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const payload = tryParsePayload(response.body);

    console.log('[UPLOAD RESPONSE]', {
      url,
      method: 'POST',
      status: response.status,
      payload,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(extractErrorMessage(payload, response.status), response.status, payload);
    }

    return payload as SiteVisitImage;
  } catch (error) {
    logNetworkError({ url, method: 'POST upload', error });

    throw error;
  } finally {
    if (uploadUri !== photo.uri) {
      void FileSystem.deleteAsync(uploadUri, { idempotent: true }).catch(() => undefined);
    }
  }
}

async function uploadDefectEvidenceImage(
  token: string,
  defectId: string,
  photo: DefectEvidenceImageUploadInput,
) {
  const url = `${API_BASE_URL}/defects/${defectId}/evidence-images`;
  const uploadFilename = createUploadFilename(photo.timestamp ?? new Date().toISOString());
  const uploadUri = await createUploadFileUri(photo.uri, uploadFilename);
  const parameters = createDefectEvidenceUploadParameters(photo);

  console.log('[UPLOAD REQUEST]', {
    url,
    method: 'POST',
    fileUri: uploadUri,
    fieldName: 'file',
    parameters,
  });

  try {
    const response = await uploadWithTimeout(url, uploadUri, {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      fieldName: 'file',
      mimeType: 'image/jpeg',
      parameters,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const payload = tryParsePayload(response.body);

    console.log('[UPLOAD RESPONSE]', {
      url,
      method: 'POST',
      status: response.status,
      payload,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(extractErrorMessage(payload, response.status), response.status, payload);
    }

    return payload as DefectEvidenceImage;
  } catch (error) {
    logNetworkError({ url, method: 'POST upload', error });

    throw error;
  } finally {
    if (uploadUri !== photo.uri) {
      void FileSystem.deleteAsync(uploadUri, { idempotent: true }).catch(() => undefined);
    }
  }
}

export interface DefectEvidenceMediaUploadInput {
  uri: string;
  /** image/jpeg (default), video/mp4, or video/quicktime. */
  contentType?: string;
  evidenceType?: string;
  note?: string;
  latitude?: number;
  longitude?: number;
  timestamp?: string;
}

async function uploadDefectEvidenceMedia(
  token: string,
  defectId: string,
  media: DefectEvidenceMediaUploadInput,
) {
  const url = `${API_BASE_URL}/defects/${defectId}/evidence-images`;
  const contentType = media.contentType ?? 'image/jpeg';
  const ext =
    contentType === 'video/mp4'
      ? '.mp4'
      : contentType === 'video/quicktime'
        ? '.mov'
        : '.jpg';
  const stamp = (media.timestamp ?? new Date().toISOString()).replace(
    /[^0-9A-Za-z_-]/g,
    '-',
  );
  const filename = `evidence_${stamp || String(Date.now())}${ext}`;
  const uploadUri = await createUploadFileUri(media.uri, filename);

  const parameters: Record<string, string> = {};
  if (media.evidenceType) parameters.evidenceType = media.evidenceType;
  if (media.note) parameters.note = media.note;
  if (typeof media.latitude === 'number' && Number.isFinite(media.latitude)) {
    parameters.latitude = String(media.latitude);
  }
  if (typeof media.longitude === 'number' && Number.isFinite(media.longitude)) {
    parameters.longitude = String(media.longitude);
  }
  if (media.timestamp) parameters.timestamp = media.timestamp;

  try {
    const response = await uploadWithTimeout(url, uploadUri, {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      fieldName: 'file',
      mimeType: contentType,
      parameters,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const payload = tryParsePayload(response.body);

    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(
        extractErrorMessage(payload, response.status),
        response.status,
        payload,
      );
    }

    return payload as DefectEvidenceImage;
  } catch (error) {
    logNetworkError({ url, method: 'POST upload', error });
    throw error;
  } finally {
    if (uploadUri !== media.uri) {
      void FileSystem.deleteAsync(uploadUri, { idempotent: true }).catch(
        () => undefined,
      );
    }
  }
}

function createUploadParameters(photo: InspectionImageUploadInput) {
  const parameters: Record<string, string> = {};

  if (typeof photo.latitude === 'number' && Number.isFinite(photo.latitude)) {
    parameters.latitude = String(photo.latitude);
  }

  if (typeof photo.longitude === 'number' && Number.isFinite(photo.longitude)) {
    parameters.longitude = String(photo.longitude);
  }

  if (photo.timestamp) {
    parameters.timestamp = photo.timestamp;
  }

  if (typeof photo.accuracyMeters === 'number' && Number.isFinite(photo.accuracyMeters)) {
    parameters.accuracyMeters = String(photo.accuracyMeters);
  }

  if (photo.capturedFixAt) {
    parameters.capturedFixAt = photo.capturedFixAt;
  }

  if (photo.mocked === true) {
    parameters.mocked = 'true';
  }

  const type = photo.type?.trim();

  if (type) {
    parameters.type = type;
  }

  if (photo.templateItemId) {
    parameters.templateItemId = photo.templateItemId;
  }

  return parameters;
}

function createDefectEvidenceUploadParameters(photo: DefectEvidenceImageUploadInput) {
  const parameters: Record<string, string> = {
    evidenceType: 'MAINTENANCE_PROOF',
  };

  if (typeof photo.latitude === 'number' && Number.isFinite(photo.latitude)) {
    parameters.latitude = String(photo.latitude);
  }

  if (typeof photo.longitude === 'number' && Number.isFinite(photo.longitude)) {
    parameters.longitude = String(photo.longitude);
  }

  if (photo.timestamp) {
    parameters.timestamp = photo.timestamp;
  }

  if (photo.note?.trim()) {
    parameters.note = photo.note.trim();
  }

  return parameters;
}

async function createUploadFileUri(sourceUri: string, filename: string) {
  if (!FileSystem.cacheDirectory) {
    return sourceUri;
  }

  const targetUri = `${FileSystem.cacheDirectory}${filename}`;

  try {
    await FileSystem.copyAsync({
      from: sourceUri,
      to: targetUri,
    });

    return targetUri;
  } catch {
    return sourceUri;
  }
}

function createUploadFilename(timestamp: string) {
  const sanitizedTimestamp = timestamp.replace(/[^0-9A-Za-z_-]/g, '-');
  const filenameSuffix = sanitizedTimestamp || String(Date.now());

  return `photo_${filenameSuffix}.jpg`;
}
