export {
  classifyComparisonSample,
  COMPARE_DIMENSION_META,
  dissectEntryKey,
  dissectIdentityKey,
  DissectLibraryPanel,
  unitLabelForKind,
  type CompareRunState,
  type CompareSelectionSnapshot,
  type DissectBookIdentity,
  type DissectBookKind,
  type DissectChapterTarget,
  type DissectOpenTargetRequest,
  type DissectReadingContext,
  type StudyAction,
  type StudyComparisonData,
  type StudyComparisonOutcome,
  type StudyComparisonSample,
  type StudyFocusDimension,
} from "./DissectLibraryPanel";
export * from "./ChapterActionsBar";
export * from "./ResourceHistoryPanel";
export * from "./JingweiEntryEditor";
export * from "./NewBookGuide";
export { buildOnboardingRequestMessage } from "./onboarding-request";
export type { OnboardingRecommendedSkill, OnboardingRequestPayload } from "./onboarding-request";
export * from "./ResourceDetailLoader";
export * from "./ResourceSaveController";
export * from "./WorkbenchCanvas";
export type { ResourceSaveBaseline, ResourceSaveResult } from "./use-resource-autosave";
export * from "./WorkbenchResourceTree";
export * from "./resource-viewers";
export * from "./useWorkbenchResources";
export * from "./StoryTreeView";
export {
  WRITING_PROGRESS_EVENT,
  dispatchWritingProgress,
  writingProgressBookId,
  writingProgressMatchesScope,
  type WritingProgressDetail,
  type WritingProgressScope,
} from "./writing-progress-event";
export {
  useWritingProgressRefresh,
  type UseWritingProgressRefreshOptions,
} from "./use-writing-progress-refresh";
export * from "./WorkflowTimelinePanel";
export * from "./ChapterToolbar";
export { WorldMapStudio, type WorldMapStudioProps } from "./world-studio/WorldMapStudio";
export {
  deriveWorkbenchActiveFocus,
  formatWorkbenchFocusCapsule,
  resolveZoneLabel,
  workbenchFocusKey,
  type DeriveWorkbenchFocusInput,
  type WorkbenchActiveFocus,
  type WorkbenchFocusKind,
} from "./workbench-focus";
export {
  WORKBENCH_DEEP_LINK_ARTIFACT_KIND,
  formatWorkbenchDeepLinkId,
  parseWorkbenchDeepLinkId,
  resolveWorkbenchDeepLink,
  type WorkbenchDeepLink,
  type WorkbenchDeepLinkTarget,
} from "./deep-link";

export { PracticeWorkshopPanel, practiceDraftStorageKey, practiceStageLabel, buildReviewRequestMessage } from "./practice/PracticeWorkshopPanel";
export type { PracticeWorkshopPanelProps, PracticeSessionDetail, PracticeSessionSummaryItem, PracticeReviewPayload } from "./practice/PracticeWorkshopPanel";
