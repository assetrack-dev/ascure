import { useMemo, useState } from 'react';
import { Alert, Image, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RootStackScreenProps } from '../navigation/types';
import { api } from '../api';
import { useSession } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { useStampedPhoto } from '../camera/useStampedPhoto';
import {
  deleteRepairPhotoFile,
  enqueueDefectMaterials,
  enqueueEvidenceEdit,
  enqueueMutation,
  enqueuePoleNoTiangLama,
  enqueueRepairCompletion,
  isTempId,
  mintTempId,
  persistRepairPhoto,
  restageQueuedRepairPhoto,
  withdrawQueuedRepairPhoto,
} from '../syncQueue';
import {
  addLocalCompletion,
  addLocalFinding,
  addLocalPhoto,
  dismissLocalCompletion,
  dismissLocalEvidenceEdit,
  dismissLocalMaterials,
  dismissLocalPoleLama,
  displayPoleLama,
  moveLocalPhotoStage,
  overlayKejanggalan,
  pendingFindingItems,
  removeLocalFinding,
  removeLocalPhoto,
  setLocalEvidenceEdit,
  setLocalMaterials,
  setLocalPoleLama,
  type LocalFinding,
  type OverlaidKejanggalan,
  type OverlaidPhoto,
} from '../maintenance/maintenanceLocal';
import { usePackPhotos } from '../maintenance/packPhotos';
import { useWorkPack } from '../maintenance/useWorkPack';
import { RepairMaterials } from '../components/RepairMaterials';
import {
  CATEGORY_LABEL,
  STAGE_LABEL,
  STATE_LABEL,
  type FindingItem,
  type MaintenanceCategory,
  type MaterialLine,
  type RepairStage,
  type WorkPole,
} from '../maintenance/types';
import { AppButton, Card, EmptyState, ErrorBanner, LoadingBlock, Screen, StatusChip, WarningBanner } from '../ui';
import { Theme, useTheme } from '../theme';
import { severityToMarkCategory } from '../utils';
import { openStreetViewAt } from '../utils/streetView';

const STAGES: RepairStage[] = ['BEFORE', 'DURING', 'AFTER'];
const WORK_TYPE_ORDER: MaintenanceCategory[] = ['RENTIS', 'SELENGGARAAN', 'CAT_TIANG'];

/** What the crew reports when they could not fix it (TNB then decides). */
const CANNOT_REPAIR_OUTCOMES: Array<{ value: string; label: string }> = [
  { value: 'EXTERNAL_CONSTRAINT', label: 'Needs outage / access / landowner' },
  { value: 'ESCALATED', label: 'Needs TNB (e.g. pole replacement)' },
  { value: 'DEFERRED', label: 'Deferred — cannot do now' },
];

type Completing = { defectId: string; kind: 'DONE' | 'CANNOT' } | null;

type PoleItem = OverlaidKejanggalan & { localFinding?: LocalFinding };

/** The "Lain-lain" pick in the add form: work the checklist does not list. */
const CUSTOM_FINDING = '__custom__';
const CUSTOM_FINDING_SEVERITY = 'MEDIUM';

/**
 * One pole in maintenance mode (docs/PLAN-maintenance-flow.md §7.1 / §6): its
 * Kejanggalan with the survey photo, stamped BEFORE / DURING / AFTER photos, and
 * "done" / "cannot repair". Everything works offline — photos and the decision
 * queue and sync when the signal returns.
 */
export function MaintenancePoleScreen() {
  const navigation = useNavigation<RootStackScreenProps<'MaintenancePole'>['navigation']>();
  const route = useRoute<RootStackScreenProps<'MaintenancePole'>['route']>();
  const { siteVisitId, assetId, workType: preferredWorkType } = route.params;
  const { user, token } = useSession();
  const { isOffline, runQueueSync } = useSync();
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { pack, local, fromCache, isLoading, error, reload } = useWorkPack(siteVisitId);
  const { resolve: photoUri } = usePackPhotos(siteVisitId);
  const { takeStampedPhoto, overlay, isStamping } = useStampedPhoto();
  const [busyStage, setBusyStage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [completing, setCompleting] = useState<Completing>(null);
  const [outcome, setOutcome] = useState<string>(CANNOT_REPAIR_OUTCOMES[0].value);
  const [notes, setNotes] = useState('');
  // Plan §13 — adding a Kejanggalan that was not in the survey.
  const [adding, setAdding] = useState(false);
  const [findingItemId, setFindingItemId] = useState<string | null>(null);
  const [findingOption, setFindingOption] = useState<string | null>(null);
  // Work type shown in the add form ('ALL' = every type the crew owns here).
  const [findingType, setFindingType] = useState<MaintenanceCategory | 'ALL'>('ALL');
  const [findingNote, setFindingNote] = useState('');
  const [isAddingFinding, setIsAddingFinding] = useState(false);
  // TNB feedback #2 — free text ("Lain-lain") when the checklist has no item for it.
  const [customLabel, setCustomLabel] = useState('');
  const [customType, setCustomType] = useState<MaintenanceCategory | null>(null);
  // Plan §20 (P2) — the kind of Rentis done, chosen at "Mark done".
  const [methodId, setMethodId] = useState<string | null>(null);
  const [methodNote, setMethodNote] = useState('');
  // Plan §20 (P3) — the crew's No Tiang Lama correction.
  const [editingLama, setEditingLama] = useState(false);
  const [lamaDraft, setLamaDraft] = useState('');

  const surveyedPole = pack?.surveyedPoles?.find((candidate) => candidate.assetId === assetId) ?? null;
  // A pole with no Kejanggalan yet is still openable to add one.
  const pole: WorkPole | null =
    pack?.poles.find((candidate) => candidate.assetId === assetId) ??
    (surveyedPole
      ? {
          assetId: surveyedPole.assetId,
          assetCode: surveyedPole.assetCode,
          refCode: surveyedPole.refCode,
          noTiangLama: surveyedPole.noTiangLama,
          latitude: surveyedPole.latitude,
          longitude: surveyedPole.longitude,
          counts: { TODO: 0, IN_PROGRESS: 0, SUBMITTED: 0, CLOSED: 0 },
          photos: surveyedPole.photos,
          kejanggalan: [],
        }
      : null);
  // §14 — survey photos of the whole pole, so the crew can match it on site.
  const polePhotos = pole?.photos ?? surveyedPole?.photos ?? [];
  const items: PoleItem[] = useMemo(() => {
    if (!pole || !pack) return [];
    const server = pole.kejanggalan.map((item) => overlayKejanggalan(item, local));
    const added = pendingFindingItems(local, pack, pole.assetId).map((item) => ({
      ...overlayKejanggalan(item, local),
      localFinding: item.localFinding,
    }));
    return [...server, ...added];
  }, [local, pack, pole]);
  const poleCode = pole ? pole.refCode || pole.assetCode : 'Pole';
  // Plan §20 (P3): a correction made here shows at once (and on new photos).
  const lama = pole ? displayPoleLama(pole.assetId, pole.noTiangLama, local) : { value: null, pending: null };
  // TNB feedback #5: every repair photo names the Pencawang and NO TIANG LAMA.
  const stamp = { pencawang: pack?.pencawangName ?? null, noTiangLama: lama.value };
  /** Plan §20 (P2): kinds of repair for a work type (Rentis types), from the pack. */
  const methodsFor = (category: MaintenanceCategory) =>
    (pack?.repairMethods ?? []).filter((method) => method.category === category);

  /** Checklist items the crew may raise on this pole (its template, its work types). */
  const findingItems: FindingItem[] = useMemo(() => {
    if (!surveyedPole || !pack?.findingTemplates) return [];
    const template = pack.findingTemplates.find((row) => row.templateId === surveyedPole.templateId);
    return (template?.items ?? []).filter((item) => surveyedPole.categories.includes(item.category));
  }, [pack, surveyedPole]);
  const chosenFinding = findingItems.find((item) => item.templateItemId === findingItemId) ?? null;
  const isCustom = findingItemId === CUSTOM_FINDING;
  /** Work types the crew may give a free-text Kejanggalan here (its scope). */
  const customTypes = useMemo(
    () => WORK_TYPE_ORDER.filter((type) => surveyedPole?.categories.includes(type)),
    [surveyedPole],
  );
  const canAddFinding = Boolean(surveyedPole && surveyedPole.categories.length > 0);
  /** The work types this crew may add on this pole (its scope), in a fixed order. */
  const ownedTypes = useMemo(
    () => WORK_TYPE_ORDER.filter((type) => findingItems.some((item) => item.category === type)),
    [findingItems],
  );
  const shownFindingItems = useMemo(
    () =>
      [...findingItems]
        .filter((item) => findingType === 'ALL' || item.category === findingType)
        .sort((left, right) => WORK_TYPE_ORDER.indexOf(left.category) - WORK_TYPE_ORDER.indexOf(right.category)),
    [findingItems, findingType],
  );

  /** Show one work type; when a single item fits, pick it (and its only option). */
  const chooseFindingType = (type: MaintenanceCategory | 'ALL') => {
    setFindingType(type);
    const fits = findingItems.filter((item) => type === 'ALL' || item.category === type);
    const only = fits.length === 1 ? fits[0] : null;
    setFindingItemId(only?.templateItemId ?? null);
    setFindingOption(only && only.options.length === 1 ? only.options[0].value : null);
  };

  const startAdding = () => {
    resetFinding();
    // Open on the work type the crew filtered by, or their only one (their scope).
    chooseFindingType(
      preferredWorkType && ownedTypes.includes(preferredWorkType)
        ? preferredWorkType
        : ownedTypes.length === 1
          ? ownedTypes[0]
          : 'ALL',
    );
    setAdding(true);
  };

  const kickSync = () => {
    if (!isOffline) void runQueueSync({ automatic: true }).catch(() => undefined);
  };

  const takePhoto = async (item: OverlaidKejanggalan, stage: RepairStage) => {
    setActionError(null);
    setBusyStage(`${item.id}:${stage}`);
    try {
      const photo = await takeStampedPhoto({ markCategory: severityToMarkCategory(item.severity), stamp });
      if (!photo) return;
      const localId = `repair_${item.id}_${Date.now().toString(36)}`;
      const durableUri = await persistRepairPhoto(photo.uri, localId);
      await addLocalPhoto({
        id: localId,
        defectId: item.id,
        stage,
        uri: durableUri,
        takenAt: photo.takenAt,
        latitude: photo.latitude,
        longitude: photo.longitude,
      });
      await enqueueMutation({
        type: 'UPLOAD_DEFECT_EVIDENCE',
        tempId: mintTempId('evidence'),
        // A Kejanggalan added on site must reach the server first.
        dependsOn: isTempId(item.id) ? [item.id] : undefined,
        payload: {
          localPhotoId: localId,
          defectId: item.id,
          evidenceType: stage,
          uri: durableUri,
          latitude: photo.latitude,
          longitude: photo.longitude,
          timestamp: photo.takenAt,
        },
        label: `${STAGE_LABEL[stage]} photo · ${poleCode}`,
        sublabel: item.remark || item.label,
        ownerUserId: user.id,
      });
      if (photo.mocked) {
        Alert.alert(
          'Mock location detected',
          'This phone is reporting a simulated GPS location. The photo is flagged for review — turn off any mock-location app.',
        );
      }
      kickSync();
    } catch (captureError) {
      setActionError(captureError instanceof Error ? captureError.message : 'Unable to take the photo.');
    } finally {
      setBusyStage(null);
    }
  };

  const confirmRemoveLocal = (photoId: string, uri: string) =>
    Alert.alert('Remove this photo?', 'Only photos that have not synced yet can be removed.', [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () =>
          void (async () => {
            if (!(await withdrawQueuedRepairPhoto(photoId))) {
              Alert.alert('Already uploading', 'This photo is being sent right now and can no longer be removed.');
              return;
            }
            await removeLocalPhoto(photoId);
            await deleteRepairPhotoFile(uri).catch(() => undefined);
          })(),
      },
    ]);

  /** Plan §20 (P1): a photo can be fixed until TNB verifies the repair. */
  const canFixPhotos = (item: PoleItem) =>
    item.canCorrect !== false && item.displayState !== 'CLOSED' && !item.localFinding?.rejectedReason;

  const queuePhotoEdit = async (
    item: PoleItem,
    photo: OverlaidPhoto,
    kind: 'DELETE' | 'MOVE',
    stage?: RepairStage,
  ) => {
    if (!photo.evidenceId) return;
    const queuedAt = new Date().toISOString();
    await setLocalEvidenceEdit({ evidenceId: photo.evidenceId, defectId: item.id, kind, stage, queuedAt });
    await enqueueEvidenceEdit({
      kind,
      evidenceId: photo.evidenceId,
      defectId: item.id,
      stage,
      queuedAt,
      label: kind === 'DELETE' ? `Delete photo · ${poleCode}` : `Move photo to ${STAGE_LABEL[stage as RepairStage]} · ${poleCode}`,
      sublabel: item.remark || item.label,
      ownerUserId: user.id,
    });
    kickSync();
  };

  const movePhoto = async (item: PoleItem, photo: OverlaidPhoto, stage: RepairStage) => {
    if (photo.pending) {
      // Still on the phone: re-file the waiting upload.
      if (!(await restageQueuedRepairPhoto(photo.id, stage))) {
        Alert.alert('Uploading now', 'This photo is being sent right now — try again in a moment.');
        return;
      }
      await moveLocalPhotoStage(photo.id, stage);
      return;
    }
    await queuePhotoEdit(item, photo, 'MOVE', stage);
  };

  /** Long-press a repair photo: move it to another stage, or delete it. */
  const photoActions = (item: PoleItem, stage: RepairStage, photo: OverlaidPhoto) => {
    if (photo.rejectedReason) {
      confirmRemoveLocal(photo.id, photo.url);
      return;
    }
    const otherStages = STAGES.filter((candidate) => candidate !== stage);
    const chooseStage = () =>
      Alert.alert('Move this photo to', undefined, [
        ...otherStages.map((target) => ({
          text: STAGE_LABEL[target],
          onPress: () => void movePhoto(item, photo, target),
        })),
        { text: 'Cancel', style: 'cancel' as const },
      ]);
    const confirmDelete = () =>
      photo.pending
        ? confirmRemoveLocal(photo.id, photo.url)
        : Alert.alert(
            'Delete this photo?',
            'It is removed from the repair (TNB keeps a record of the change). Take a new one if needed.',
            [
              { text: 'Keep', style: 'cancel' },
              { text: 'Delete', style: 'destructive', onPress: () => void queuePhotoEdit(item, photo, 'DELETE') },
            ],
          );
    Alert.alert(`${STAGE_LABEL[stage]} photo`, 'Fix this photo?', [
      { text: 'Move to another stage', onPress: chooseStage },
      { text: 'Delete', style: 'destructive', onPress: confirmDelete },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  /** Plan §20 (P3): save the corrected No Tiang Lama (queues like photos). */
  const saveLama = async () => {
    if (!pole) return;
    const value = lamaDraft.replace(/\s+/g, ' ').trim() || null;
    if (value && value.length > 60) {
      setActionError('No Tiang Lama is too long (60 characters at most).');
      return;
    }
    setActionError(null);
    setEditingLama(false);
    if (value === lama.value) return;
    const queuedAt = new Date().toISOString();
    await setLocalPoleLama(pole.assetId, value, queuedAt);
    await enqueuePoleNoTiangLama({
      assetId: pole.assetId,
      value,
      queuedAt,
      label: `No Tiang Lama → ${value ?? '(blank)'} · ${poleCode}`,
      ownerUserId: user.id,
    });
    kickSync();
  };

  const submitCompletion = async (item: OverlaidKejanggalan) => {
    if (!completing) return;
    const isCannot = completing.kind === 'CANNOT';
    const resolutionOutcome = isCannot ? outcome : 'REPAIRED';
    const trimmed = notes.trim() || null;
    if (isCannot && !trimmed) {
      setActionError('Say why it cannot be repaired — TNB decides from this note.');
      return;
    }
    // Plan §20 (P2): a repaired Rentis says which kind of Rentis was done.
    const methods = isCannot ? [] : methodsFor(item.category);
    const method = methods.find((candidate) => candidate.id === methodId) ?? null;
    if (methods.length > 0 && !method) {
      setActionError(`Choose the ${CATEGORY_LABEL[item.category]} type done.`);
      return;
    }
    const methodText = method?.requiresNote ? methodNote.replace(/\s+/g, ' ').trim() || null : null;
    if (method?.requiresNote && !methodText) {
      setActionError(`"${method.label}" — describe the work done.`);
      return;
    }
    setActionError(null);
    await addLocalCompletion({
      defectId: item.id,
      resolutionOutcome,
      notes: trimmed,
      queuedAt: new Date().toISOString(),
      repairMethodId: method?.id ?? null,
      repairMethodLabel: method?.label ?? null,
      repairMethodNote: methodText,
    });
    await enqueueRepairCompletion({
      defectId: item.id,
      resolutionOutcome,
      maintenanceNotes: trimmed,
      repairMethodId: method?.id ?? null,
      repairMethodNote: methodText,
      label: `${isCannot ? 'Cannot repair' : 'Repair done'} · ${poleCode}`,
      sublabel: item.remark || item.label,
      ownerUserId: user.id,
    });
    setCompleting(null);
    setNotes('');
    setMethodId(null);
    setMethodNote('');
    kickSync();
  };

  /** TNB feedback #1 — save the whole materials list; it queues like photos. */
  const saveMaterials = async (item: OverlaidKejanggalan, lines: MaterialLine[]) => {
    const queuedAt = new Date().toISOString();
    await setLocalMaterials(item.id, lines, queuedAt);
    await enqueueDefectMaterials({
      defectId: item.id,
      items: lines.map((line) => ({ materialId: line.materialId, quantity: line.quantity })),
      queuedAt,
      label: `Bahan digunakan · ${poleCode}`,
      sublabel: item.remark || item.label,
      ownerUserId: user.id,
    });
    kickSync();
  };

  const resetFinding = () => {
    setAdding(false);
    setFindingItemId(null);
    setFindingOption(null);
    setFindingNote('');
    setCustomLabel('');
    setCustomType(null);
  };

  const chooseCustom = () => {
    setFindingItemId(CUSTOM_FINDING);
    setFindingOption(null);
    setCustomType(
      findingType !== 'ALL' && customTypes.includes(findingType)
        ? findingType
        : customTypes.length === 1
          ? customTypes[0]
          : null,
    );
  };

  /**
   * Add a Kejanggalan found on site (plan §13): the stamped BEFORE photo IS the
   * proof, so it is taken first; nothing is queued if the camera is cancelled.
   * Works offline — the add and the photo sync in order.
   */
  const addFinding = async () => {
    if (!pole || !pack || (!chosenFinding && !isCustom)) return;
    const custom = isCustom ? customLabel.replace(/\s+/g, ' ').trim() : null;
    if (isCustom && (!custom || custom.length < 3)) {
      setActionError('Type what you found (at least 3 letters).');
      return;
    }
    if (isCustom && !customType) {
      setActionError('Pick the work type.');
      return;
    }
    const option = chosenFinding?.options.find((candidate) => candidate.value === findingOption) ?? null;
    if (chosenFinding && chosenFinding.options.length > 0 && !option) {
      setActionError('Pick which defect it is.');
      return;
    }
    const label = custom ?? chosenFinding!.label;
    const category = (isCustom ? customType : chosenFinding!.category) as MaintenanceCategory;
    const alreadyOpen = items.some(
      (item) =>
        item.label.toUpperCase() === label.toUpperCase() &&
        item.displayState !== 'CLOSED' &&
        !item.localFinding?.rejectedReason,
    );
    if (alreadyOpen) {
      setActionError('This pole already has an open Kejanggalan for that item — use it below.');
      return;
    }
    setActionError(null);
    setIsAddingFinding(true);
    try {
      const severity = isCustom ? CUSTOM_FINDING_SEVERITY : option?.severity ?? chosenFinding!.severity;
      const photo = await takeStampedPhoto({ markCategory: severityToMarkCategory(severity), stamp });
      if (!photo) return;

      const tempId = mintTempId('defect');
      const note = findingNote.trim() || null;
      const remark = [option?.label, note].filter(Boolean).join(' — ') || null;
      const localId = `repair_${tempId}_${Date.now().toString(36)}`;
      const durableUri = await persistRepairPhoto(photo.uri, localId);

      await addLocalFinding({
        tempId,
        siteVisitId,
        assetId: pole.assetId,
        label,
        remark,
        severity,
        category,
        addedAt: new Date().toISOString(),
      });
      await enqueueMutation({
        type: 'CREATE_DEFECT_FINDING',
        tempId,
        payload: {
          siteVisitId,
          assetId: pole.assetId,
          templateItemId: isCustom ? null : chosenFinding!.templateItemId,
          optionValue: option?.value ?? null,
          customLabel: custom,
          category: isCustom ? category : null,
          note,
          clientRef: tempId,
        },
        label: `New Kejanggalan · ${poleCode}`,
        sublabel: remark ?? label,
        ownerUserId: user.id,
      });
      await addLocalPhoto({
        id: localId,
        defectId: tempId,
        stage: 'BEFORE',
        uri: durableUri,
        takenAt: photo.takenAt,
        latitude: photo.latitude,
        longitude: photo.longitude,
      });
      await enqueueMutation({
        type: 'UPLOAD_DEFECT_EVIDENCE',
        tempId: mintTempId('evidence'),
        dependsOn: [tempId],
        payload: {
          localPhotoId: localId,
          defectId: tempId,
          evidenceType: 'BEFORE',
          uri: durableUri,
          latitude: photo.latitude,
          longitude: photo.longitude,
          timestamp: photo.takenAt,
        },
        label: `Before photo · ${poleCode}`,
        sublabel: remark ?? label,
        ownerUserId: user.id,
      });
      if (photo.mocked) {
        Alert.alert(
          'Mock location detected',
          'This phone is reporting a simulated GPS location. The photo is flagged for review — turn off any mock-location app.',
        );
      }
      resetFinding();
      kickSync();
    } catch (addError) {
      setActionError(addError instanceof Error ? addError.message : 'Unable to add the Kejanggalan.');
    } finally {
      setIsAddingFinding(false);
    }
  };

  /** Manager: delete a Kejanggalan added by mistake during maintenance — online only (the server re-checks). */
  const confirmDeleteFinding = (item: PoleItem) => {
    if (isOffline) {
      Alert.alert('Needs signal', 'Deleting a Kejanggalan needs a connection. Try again when you have signal.');
      return;
    }
    Alert.alert(
      'Delete this Kejanggalan?',
      `"${item.remark || item.label}"

Only if it was added by mistake. Its repair photos are removed from the report. This cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setActionError(null);
              try {
                await api.deleteFinding(token, item.id);
                await reload();
              } catch (deleteError) {
                setActionError(
                  deleteError instanceof Error ? deleteError.message : 'Unable to delete the Kejanggalan.',
                );
              }
            })();
          },
        },
      ],
    );
  };

  const dismissFinding = async (finding: LocalFinding) => {
    const files = await removeLocalFinding(finding.tempId);
    await Promise.all(files.map((uri) => deleteRepairPhotoFile(uri).catch(() => undefined)));
  };

  const openDirections = () => {
    if (!pole || pole.latitude === null || pole.longitude === null) return;
    const url = `https://www.google.com/maps/dir/?api=1&destination=${pole.latitude},${pole.longitude}`;
    void Linking.openURL(url).catch(() =>
      Alert.alert('Unable to open directions', 'Install or enable Google Maps.'),
    );
  };

  const openPhotos = (urls: string[], index: number, title: string) =>
    navigation.navigate('ImagePreview', {
      images: urls.map((uri) => ({ uri, title })),
      index,
    });

  return (
    <Screen
      title={poleCode}
      subtitle={pole ? [pole.refCode ? pole.assetCode : null, lama.value ? `Lama ${lama.value}` : null].filter(Boolean).join(' · ') || undefined : undefined}
      keyboardAware
      leftAction={{ icon: 'back', onPress: () => navigation.goBack(), accessibilityLabel: 'Back' }}
      rightAction={{ icon: 'refresh', onPress: () => void reload(), accessibilityLabel: 'Refresh', disabled: isLoading }}
    >
      {overlay}
      <ErrorBanner message={error ?? actionError} />
      {fromCache || isOffline ? (
        <WarningBanner message="Offline — photos and decisions are saved on this phone and sync when you have signal." />
      ) : null}
      {isLoading && !pack ? <LoadingBlock label="Loading pole…" /> : null}

      {pack && !pole ? (
        <Card>
          <EmptyState icon="alert-circle" title="Pole not in this package" description="It may have been moved to another team. Refresh the package." />
        </Card>
      ) : null}

      {pole ? (
        <View style={styles.navRow}>
          <View style={styles.navButton}>
            <AppButton
              label="Navigate to pole"
              onPress={openDirections}
              disabled={pole.latitude === null || pole.longitude === null}
            />
          </View>
          {pole.latitude !== null && pole.longitude !== null ? (
            <View style={styles.navButton}>
              <AppButton
                label="Street View"
                variant="secondary"
                onPress={() => openStreetViewAt(pole.latitude as number, pole.longitude as number)}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {pole && (pole.canEditNoTiangLama || lama.pending) ? (
        <Card>
          <Text style={styles.sectionFirst}>No Tiang Lama</Text>
          {editingLama ? (
            <View>
              <TextInput
                value={lamaDraft}
                onChangeText={setLamaDraft}
                placeholder="Number painted on the pole now"
                placeholderTextColor={theme.colors.textMuted}
                autoCapitalize="characters"
                maxLength={60}
                style={styles.input}
              />
              <View style={styles.actionRow}>
                <View style={styles.navButton}>
                  <AppButton label="Cancel" variant="ghost" onPress={() => setEditingLama(false)} />
                </View>
                <View style={styles.navButton}>
                  <AppButton label="Save" variant="primary" onPress={() => void saveLama()} />
                </View>
              </View>
            </View>
          ) : (
            <View style={styles.lamaRow}>
              <Text style={styles.lamaValue}>{lama.value ?? '—'}</Text>
              {pole.canEditNoTiangLama ? (
                <Pressable
                  onPress={() => {
                    setLamaDraft(lama.value ?? '');
                    setEditingLama(true);
                  }}
                >
                  <Text style={styles.link}>Edit</Text>
                </Pressable>
              ) : null}
            </View>
          )}
          {lama.pending && !lama.pending.rejectedReason && !lama.pending.syncedAt ? (
            <Text style={styles.hint}>Changed on this phone — waiting to sync.</Text>
          ) : null}
          {lama.pending?.rejectedReason ? (
            <View style={styles.rejected}>
              <Text style={styles.rejectedText}>Not accepted: {lama.pending.rejectedReason}</Text>
              <Pressable onPress={() => void dismissLocalPoleLama(pole.assetId)}>
                <Text style={styles.link}>Dismiss</Text>
              </Pressable>
            </View>
          ) : null}
          {!editingLama && !lama.pending ? (
            <Text style={styles.muted}>Repainted? Correct it here — TNB sees the old and new number.</Text>
          ) : null}
        </Card>
      ) : null}

      {pole ? (
        <Card>
          <Text style={styles.sectionFirst}>Survey photos of this pole</Text>
          {polePhotos.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbRow}>
              {polePhotos.map((photo, index) => (
                <Pressable
                  key={photo.id}
                  onPress={() =>
                    navigation.navigate('ImagePreview', {
                      images: polePhotos.map((entry) => ({
                        uri: photoUri(entry.url),
                        title: entry.label ?? `Survey photo · ${poleCode}`,
                      })),
                      index,
                    })
                  }
                >
                  <Image source={{ uri: photoUri(photo.url) }} style={styles.polePhoto} />
                  {photo.label ? (
                    <Text style={styles.polePhotoLabel} numberOfLines={1}>
                      {photo.label}
                    </Text>
                  ) : null}
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            <Text style={styles.muted}>No survey photo of this pole.</Text>
          )}
        </Card>
      ) : null}

      {pole && canAddFinding && !adding ? (
        <View style={styles.addRow}>
          <AppButton
            label="+ Add Kejanggalan (not in survey)"
            variant="secondary"
            onPress={startAdding}
          />
        </View>
      ) : null}
      {pole && pack && !pack.surveyedPoles ? (
        <Text style={styles.hint}>
          To add a new Kejanggalan here, refresh this package once while you have signal.
        </Text>
      ) : null}

      {adding ? (
        <Card>
          <Text style={styles.title}>New Kejanggalan on {poleCode}</Text>
          <Text style={styles.muted}>
            Found after the survey (e.g. Rentis now needed). Take the BEFORE photo to add it, then repair it as usual.
          </Text>
          {ownedTypes.length > 1 ? (
            <View style={styles.typeRow}>
              {(['ALL', ...ownedTypes] as Array<MaintenanceCategory | 'ALL'>).map((type) => {
                const active = findingType === type;
                return (
                  <Pressable
                    key={type}
                    onPress={() => chooseFindingType(type)}
                    style={[styles.typeChip, active && styles.typeChipActive]}
                  >
                    <Text style={[styles.typeChipText, active && styles.typeChipTextActive]}>
                      {type === 'ALL' ? 'All' : CATEGORY_LABEL[type]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {surveyedPole && surveyedPole.categories.length > 0 ? (
            <Text style={styles.hint}>
              Your work here:{' '}
              {WORK_TYPE_ORDER.filter((type) => surveyedPole.categories.includes(type))
                .map((type) => CATEGORY_LABEL[type])
                .join(', ')}
            </Text>
          ) : null}
          <Text style={styles.section}>Checklist item</Text>
          {shownFindingItems.map((candidate, index) => {
            const active = findingItemId === candidate.templateItemId;
            const firstOfType =
              findingType === 'ALL' && shownFindingItems[index - 1]?.category !== candidate.category;
            return (
              <View key={candidate.templateItemId}>
              {firstOfType && ownedTypes.length > 1 ? (
                <Text style={styles.typeHeading}>{CATEGORY_LABEL[candidate.category]}</Text>
              ) : null}
              <Pressable
                onPress={() => {
                  setFindingItemId(candidate.templateItemId);
                  setFindingOption(candidate.options.length === 1 ? candidate.options[0].value : null);
                }}
                style={[styles.option, active && styles.optionActive]}
              >
                <Feather
                  name={active ? 'check-circle' : 'circle'}
                  size={16}
                  color={active ? theme.colors.primary : theme.colors.textMuted}
                />
                <Text style={styles.optionText}>
                  {candidate.label}
                  <Text style={styles.optionMeta}>{`  ·  ${CATEGORY_LABEL[candidate.category]}`}</Text>
                </Text>
              </Pressable>
              </View>
            );
          })}
          {/* TNB feedback #2: work the checklist does not list. */}
          {customTypes.length > 0 ? (
            <Pressable onPress={chooseCustom} style={[styles.option, isCustom && styles.optionActive]}>
              <Feather
                name={isCustom ? 'check-circle' : 'edit-3'}
                size={16}
                color={isCustom ? theme.colors.primary : theme.colors.textMuted}
              />
              <Text style={styles.optionText}>
                Lain-lain — tulis sendiri
                <Text style={styles.optionMeta}>{'  ·  not in the checklist'}</Text>
              </Text>
            </Pressable>
          ) : null}
          {isCustom ? (
            <>
              <Text style={styles.section}>Kejanggalan</Text>
              <TextInput
                value={customLabel}
                onChangeText={setCustomLabel}
                placeholder="e.g. Talian servis tergantung rendah"
                placeholderTextColor={theme.colors.textMuted}
                maxLength={200}
                style={styles.input}
              />
              {customTypes.length > 1 ? (
                <>
                  <Text style={styles.section}>Work type</Text>
                  <View style={styles.typeRow}>
                    {customTypes.map((type) => {
                      const active = customType === type;
                      return (
                        <Pressable
                          key={type}
                          onPress={() => setCustomType(type)}
                          style={[styles.typeChip, active && styles.typeChipActive]}
                        >
                          <Text style={[styles.typeChipText, active && styles.typeChipTextActive]}>
                            {CATEGORY_LABEL[type]}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </>
              ) : (
                <Text style={styles.hint}>Work type: {customTypes.map((type) => CATEGORY_LABEL[type]).join(', ')}</Text>
              )}
            </>
          ) : null}
          {chosenFinding && chosenFinding.options.length > 1 ? (
            <>
              <Text style={styles.section}>Which defect</Text>
              {chosenFinding.options.map((option) => {
                const active = findingOption === option.value;
                return (
                  <Pressable
                    key={option.value}
                    onPress={() => setFindingOption(option.value)}
                    style={[styles.option, active && styles.optionActive]}
                  >
                    <Feather
                      name={active ? 'check-circle' : 'circle'}
                      size={16}
                      color={active ? theme.colors.primary : theme.colors.textMuted}
                    />
                    <Text style={styles.optionText}>
                      {option.label}
                      <Text style={styles.optionMeta}>{`  ·  ${option.severity}`}</Text>
                    </Text>
                  </Pressable>
                );
              })}
            </>
          ) : null}
          <Text style={styles.section}>Note (optional)</Text>
          <TextInput
            value={findingNote}
            onChangeText={setFindingNote}
            placeholder="What you found"
            placeholderTextColor={theme.colors.textMuted}
            multiline
            style={styles.input}
          />
          <View style={styles.actionRow}>
            <View style={styles.navButton}>
              <AppButton label="Cancel" variant="ghost" onPress={resetFinding} />
            </View>
            <View style={styles.navButton}>
              <AppButton
                label={isAddingFinding || isStamping ? 'Saving…' : 'Take BEFORE photo & add'}
                onPress={() => void addFinding()}
                disabled={
                  (isCustom
                    ? customLabel.trim().length < 3 || !customType
                    : !chosenFinding || (chosenFinding.options.length > 0 && !findingOption)) ||
                  isAddingFinding ||
                  isStamping
                }
              />
            </View>
          </View>
        </Card>
      ) : null}

      {items.map((item) => {
        const workable =
          (item.displayState === 'TODO' || item.displayState === 'IN_PROGRESS') &&
          !item.pendingCompletion &&
          !item.localFinding?.rejectedReason;
        const hasBefore = item.allPhotos.BEFORE.length > 0;
        const hasAfter = item.allPhotos.AFTER.length > 0;
        const surveyUrls = item.surveyPhotos.map((photo) => photoUri(photo.url));
        const isThisCompleting = completing?.defectId === item.id;

        return (
          <Card key={item.id}>
            <View style={styles.chipRow}>
              {item.isEmergency ? <StatusChip label="EMERGENCY" tone="danger" /> : null}
              {item.isNewFinding ? <StatusChip label="NEW FINDING" tone="info" /> : null}
              <StatusChip label={item.severity} tone={item.severity === 'CRITICAL' || item.severity === 'HIGH' ? 'danger' : 'warning'} />
              <StatusChip label={CATEGORY_LABEL[item.category]} />
              <StatusChip
                label={item.pendingCompletion && !item.pendingCompletion.rejectedReason ? 'Submitted · waiting to sync' : STATE_LABEL[item.displayState]}
                tone={item.displayState === 'CLOSED' ? 'success' : item.displayState === 'SUBMITTED' ? 'info' : item.displayState === 'IN_PROGRESS' ? 'warning' : 'neutral'}
              />
            </View>
            <Text style={styles.title}>{item.remark || item.label}</Text>
            {item.remark ? <Text style={styles.muted}>{item.label}</Text> : null}
            <Text style={styles.muted}>
              {[
                item.team
                  ? `Team ${item.team.name}`
                  : item.localFinding
                    ? 'Team set when it syncs'
                    : 'Not assigned to a team yet',
                item.dueDate ? `Target ${formatDate(item.dueDate)}` : null]
                .filter(Boolean)
                .join(' · ')}
            </Text>

            {item.displayState === 'IN_PROGRESS' && item.sentBackReason ? (
              <View style={styles.sentBack}>
                <Feather name="corner-up-left" size={14} color={theme.colors.warningText} />
                <Text style={styles.sentBackText}>{item.sentBackReason}</Text>
              </View>
            ) : null}
            {item.canDelete && !item.localFinding && !item.pendingCompletion ? (
              <Pressable
                onPress={() => confirmDeleteFinding(item)}
                accessibilityRole="button"
                style={styles.deleteFinding}
              >
                <Feather name="trash-2" size={14} color={theme.colors.dangerText} />
                <Text style={styles.deleteFindingText}>Delete (added by mistake)</Text>
              </Pressable>
            ) : null}
            {item.localFinding && !item.localFinding.realId && !item.localFinding.rejectedReason ? (
              <Text style={styles.hint}>Added on this phone — waiting to sync.</Text>
            ) : null}
            {item.localFinding?.rejectedReason ? (
              <View style={styles.rejected}>
                <Text style={styles.rejectedText}>Not accepted: {item.localFinding.rejectedReason}</Text>
                <Pressable onPress={() => void dismissFinding(item.localFinding as LocalFinding)}>
                  <Text style={styles.link}>Dismiss</Text>
                </Pressable>
              </View>
            ) : null}
            {item.pendingCompletion?.rejectedReason ? (
              <View style={styles.rejected}>
                <Text style={styles.rejectedText}>Not accepted: {item.pendingCompletion.rejectedReason}</Text>
                <Pressable onPress={() => void dismissLocalCompletion(item.id)}>
                  <Text style={styles.link}>Dismiss</Text>
                </Pressable>
              </View>
            ) : null}

            <Text style={styles.section}>Survey photo</Text>
            {surveyUrls.length > 0 ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbRow}>
                {surveyUrls.map((uri, index) => (
                  <Pressable key={uri} onPress={() => openPhotos(surveyUrls, index, 'Survey photo')}>
                    <Image source={{ uri }} style={styles.thumb} />
                  </Pressable>
                ))}
              </ScrollView>
            ) : (
              <Text style={styles.muted}>
                {item.isNewFinding ? 'New finding — not in the survey.' : 'No survey photo for this Kejanggalan.'}
              </Text>
            )}

            {STAGES.map((stage) => {
              const photos = item.allPhotos[stage];
              const busy = busyStage === `${item.id}:${stage}`;
              return (
                <View key={stage}>
                  <Text style={styles.section}>
                    {STAGE_LABEL[stage]}
                    {stage === 'DURING' ? ' (optional)' : ' *'}
                  </Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbRow}>
                    {photos.map((photo, index) => (
                      <Pressable
                        key={photo.id}
                        onPress={() => openPhotos(photos.map((entry) => photoUri(entry.url)), index, `${STAGE_LABEL[stage]} photo`)}
                        onLongPress={
                          photo.pending || photo.rejectedReason || (photo.evidenceId && canFixPhotos(item))
                            ? () => photoActions(item, stage, photo)
                            : undefined
                        }
                      >
                        <Image source={{ uri: photoUri(photo.url) }} style={styles.thumb} />
                        {photo.rejectedReason ? (
                          <View style={[styles.badge, styles.badgeDanger]}>
                            <Text style={styles.badgeText}>Rejected</Text>
                          </View>
                        ) : photo.pending || photo.editPending ? (
                          <View style={styles.badge}>
                            <Feather name="upload-cloud" size={11} color="#ffffff" />
                          </View>
                        ) : null}
                      </Pressable>
                    ))}
                    {workable || (canFixPhotos(item) && item.displayState === 'SUBMITTED') ? (
                      // Plan §20: a submitted, not-yet-verified repair can still
                      // get a replacement photo (TNB sees it was changed).
                      <Pressable
                        onPress={() => void takePhoto(item, stage)}
                        disabled={busyStage !== null || isStamping}
                        style={({ pressed }) => [styles.addThumb, pressed && styles.pressed, (busyStage !== null || isStamping) && styles.disabled]}
                      >
                        <Feather name={busy ? 'loader' : 'camera'} size={20} color={theme.colors.primary} />
                        <Text style={styles.addThumbText}>{busy ? 'Saving…' : 'Take'}</Text>
                      </Pressable>
                    ) : null}
                  </ScrollView>
                  {photos
                    .filter((photo) => photo.editRejectedReason && photo.evidenceId)
                    .map((photo) => (
                      <View key={`edit-${photo.id}`} style={styles.rejected}>
                        <Text style={styles.rejectedText}>Photo change not accepted: {photo.editRejectedReason}</Text>
                        <Pressable onPress={() => void dismissLocalEvidenceEdit(photo.evidenceId as string)}>
                          <Text style={styles.link}>Dismiss</Text>
                        </Pressable>
                      </View>
                    ))}
                </View>
              );
            })}
            {canFixPhotos(item) &&
            STAGES.some((stage) => item.allPhotos[stage].length > 0) ? (
              <Text style={styles.hint}>Wrong photo? Press and hold it to move it to Before / After or delete it.</Text>
            ) : null}
            {(() => {
              // Plan §20 (P2): the kind of repair recorded (or waiting to sync).
              const label = item.pendingCompletion?.repairMethodLabel ?? item.repairMethod?.label ?? null;
              const note = item.pendingCompletion?.repairMethodLabel
                ? item.pendingCompletion.repairMethodNote
                : item.repairMethod?.note;
              return label ? (
                <Text style={styles.muted}>
                  {CATEGORY_LABEL[item.category]} type: {label}
                  {note ? ` — ${note}` : ''}
                </Text>
              ) : null;
            })()}

            <RepairMaterials
              lines={item.displayMaterials}
              pending={item.pendingMaterials}
              catalog={pack?.materialCatalog ?? []}
              canEdit={!item.localFinding?.rejectedReason}
              onSave={(lines) => saveMaterials(item, lines)}
              onDismissRejected={() => void dismissLocalMaterials(item.id)}
            />

            {workable && !isThisCompleting ? (
              <View style={styles.actionRow}>
                <View style={styles.navButton}>
                  <AppButton
                    label="Mark done"
                    variant="success"
                    disabled={!hasBefore || !hasAfter || (!item.team && !item.localFinding)}
                    onPress={() => {
                      setNotes('');
                      setMethodId(null);
                      setMethodNote('');
                      setCompleting({ defectId: item.id, kind: 'DONE' });
                    }}
                  />
                </View>
                <View style={styles.navButton}>
                  <AppButton
                    label="Cannot repair"
                    variant="secondary"
                    disabled={!hasBefore || (!item.team && !item.localFinding)}
                    onPress={() => {
                      setNotes('');
                      setOutcome(CANNOT_REPAIR_OUTCOMES[0].value);
                      setCompleting({ defectId: item.id, kind: 'CANNOT' });
                    }}
                  />
                </View>
              </View>
            ) : null}
            {workable && !isThisCompleting && (!hasBefore || !hasAfter) ? (
              <Text style={styles.hint}>
                {!hasBefore ? 'Take a BEFORE photo first.' : 'Take an AFTER photo to mark it done (or report cannot repair).'}
              </Text>
            ) : null}

            {isThisCompleting ? (
              <View style={styles.completeBox}>
                <Text style={styles.section}>
                  {completing?.kind === 'CANNOT'
                    ? 'Why can it not be repaired?'
                    : methodsFor(item.category).length > 0
                      ? `${CATEGORY_LABEL[item.category]} type *`
                      : 'Repair notes (optional)'}
                </Text>
                {completing?.kind === 'CANNOT'
                  ? CANNOT_REPAIR_OUTCOMES.map((option) => (
                      <Pressable
                        key={option.value}
                        onPress={() => setOutcome(option.value)}
                        style={[styles.option, outcome === option.value && styles.optionActive]}
                      >
                        <Feather
                          name={outcome === option.value ? 'check-circle' : 'circle'}
                          size={16}
                          color={outcome === option.value ? theme.colors.primary : theme.colors.textMuted}
                        />
                        <Text style={styles.optionText}>{option.label}</Text>
                      </Pressable>
                    ))
                  : null}
                {completing?.kind === 'DONE' && methodsFor(item.category).length > 0 ? (
                  <View>
                    {methodsFor(item.category).map((method) => (
                      <Pressable
                        key={method.id}
                        onPress={() => setMethodId(method.id)}
                        style={[styles.option, methodId === method.id && styles.optionActive]}
                      >
                        <Feather
                          name={methodId === method.id ? 'check-circle' : 'circle'}
                          size={16}
                          color={methodId === method.id ? theme.colors.primary : theme.colors.textMuted}
                        />
                        <Text style={styles.optionText}>{method.label}</Text>
                      </Pressable>
                    ))}
                    {methodsFor(item.category).find((method) => method.id === methodId)?.requiresNote ? (
                      <TextInput
                        value={methodNote}
                        onChangeText={setMethodNote}
                        placeholder="Describe the work done (required)"
                        placeholderTextColor={theme.colors.textMuted}
                        maxLength={300}
                        style={styles.input}
                      />
                    ) : null}
                    <Text style={styles.section}>Repair notes (optional)</Text>
                  </View>
                ) : null}
                <TextInput
                  value={notes}
                  onChangeText={setNotes}
                  placeholder={completing?.kind === 'CANNOT' ? 'Explain for TNB (required)' : 'What was done'}
                  placeholderTextColor={theme.colors.textMuted}
                  multiline
                  style={styles.input}
                />
                <View style={styles.actionRow}>
                  <View style={styles.navButton}>
                    <AppButton label="Cancel" variant="ghost" onPress={() => setCompleting(null)} />
                  </View>
                  <View style={styles.navButton}>
                    <AppButton
                      label={completing?.kind === 'CANNOT' ? 'Send to TNB' : 'Submit repair'}
                      variant={completing?.kind === 'CANNOT' ? 'primary' : 'success'}
                      onPress={() => void submitCompletion(item)}
                    />
                  </View>
                </View>
              </View>
            ) : null}
          </Card>
        );
      })}
      <View style={styles.bottomSpace} />
    </Screen>
  );
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('en-MY', { day: '2-digit', month: 'short', year: 'numeric' });
}

function createStyles(theme: Theme) {
  return StyleSheet.create({
    // Plan §20 (P3) — No Tiang Lama card.
    lamaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
    lamaValue: { fontSize: 18, fontWeight: '700', color: theme.colors.textPrimary },
    navRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
    addRow: { marginBottom: 12 },
    optionMeta: { fontFamily: theme.fonts.body, fontSize: 12, color: theme.colors.textMuted },
    navButton: { flex: 1 },
    typeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
    typeChip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.borderStrong,
    },
    typeChipActive: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
    typeChipText: { fontFamily: theme.fonts.bodySemibold, fontSize: 13, color: theme.colors.textSecondary },
    typeChipTextActive: { color: theme.colors.textOnPrimary },
    typeHeading: {
      fontFamily: theme.fonts.bodySemibold,
      fontSize: 12,
      color: theme.colors.textMuted,
      textTransform: 'uppercase',
      marginTop: 8,
      marginBottom: 2,
    },
    sectionFirst: { fontFamily: theme.fonts.bodySemibold, fontSize: 13, color: theme.colors.textSecondary, marginBottom: 8 },
    polePhoto: { width: 120, height: 120, borderRadius: 8, backgroundColor: theme.colors.surfaceMuted },
    polePhotoLabel: { width: 120, fontFamily: theme.fonts.body, fontSize: 11, color: theme.colors.textSecondary, marginTop: 3 },
    chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 },
    title: { fontFamily: theme.fonts.bodySemibold, fontSize: 16, color: theme.colors.textPrimary },
    muted: { fontFamily: theme.fonts.body, fontSize: 13, color: theme.colors.textSecondary, marginTop: 2 },
    section: {
      fontFamily: theme.fonts.bodySemibold,
      fontSize: 12,
      color: theme.colors.textSecondary,
      marginTop: 14,
      marginBottom: 6,
      textTransform: 'uppercase',
      letterSpacing: 0.4,
    },
    thumbRow: { gap: 8 },
    thumb: { width: 84, height: 84, borderRadius: 8, backgroundColor: theme.colors.surfaceMuted },
    addThumb: {
      width: 84,
      height: 84,
      borderRadius: 8,
      borderWidth: 1.5,
      borderStyle: 'dashed',
      borderColor: theme.colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
    },
    addThumbText: { fontFamily: theme.fonts.bodySemibold, fontSize: 12, color: theme.colors.primary },
    badge: {
      position: 'absolute',
      right: 4,
      top: 4,
      backgroundColor: 'rgba(15, 23, 42, 0.8)',
      borderRadius: 6,
      paddingHorizontal: 4,
      paddingVertical: 2,
    },
    badgeDanger: { backgroundColor: theme.colors.danger },
    badgeText: { color: '#ffffff', fontSize: 10, fontFamily: theme.fonts.bodySemibold },
    actionRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
    hint: { fontFamily: theme.fonts.body, fontSize: 12, color: theme.colors.textMuted, marginTop: 6 },
    sentBack: {
      flexDirection: 'row',
      gap: 6,
      marginTop: 10,
      padding: 10,
      borderRadius: 8,
      backgroundColor: theme.colors.warningSoft,
    },
    sentBackText: { flex: 1, fontFamily: theme.fonts.body, fontSize: 13, color: theme.colors.warningText },
    deleteFinding: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginTop: 8, paddingVertical: 4 },
    deleteFindingText: { fontFamily: theme.fonts.bodyBold, fontSize: 13, color: theme.colors.dangerText },
    rejected: {
      marginTop: 10,
      padding: 10,
      borderRadius: 8,
      backgroundColor: theme.colors.dangerSoft,
      gap: 6,
    },
    rejectedText: { fontFamily: theme.fonts.body, fontSize: 13, color: theme.colors.dangerText },
    link: { fontFamily: theme.fonts.bodySemibold, fontSize: 13, color: theme.colors.primary },
    completeBox: { marginTop: 14, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 4 },
    option: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 10,
      paddingHorizontal: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      marginBottom: 6,
    },
    optionActive: { borderColor: theme.colors.primary, backgroundColor: theme.colors.primarySoft },
    optionText: { flex: 1, fontFamily: theme.fonts.body, fontSize: 14, color: theme.colors.textPrimary },
    input: {
      minHeight: 72,
      borderWidth: 1,
      borderColor: theme.colors.borderStrong,
      borderRadius: theme.radius.control,
      padding: 10,
      fontFamily: theme.fonts.body,
      fontSize: 14,
      color: theme.colors.textPrimary,
      textAlignVertical: 'top',
      marginTop: 4,
    },
    pressed: { opacity: 0.7 },
    disabled: { opacity: 0.5 },
    bottomSpace: { height: 32 },
  });
}
