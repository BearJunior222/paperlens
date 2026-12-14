import type { ModelProfile, SaveModelProfileInput } from './types'

export const NEW_MODEL_DRAFT_KEY = '__new__'

export function profileToModelForm(p: ModelProfile): SaveModelProfileInput {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    modelId: p.modelId,
    supportsVision: p.supportsVision,
    isDefaultText: p.isDefaultText,
    isDefaultVision: p.isDefaultVision
  }
}

export function isModelDraftDirty(
  draft: SaveModelProfileInput,
  savedProfile: ModelProfile | null | undefined
): boolean {
  if (!savedProfile) {
    return Boolean(
      draft.name.trim() || draft.modelId.trim() || draft.apiKey.trim()
    )
  }
  return (
    draft.name !== savedProfile.name ||
    draft.baseUrl !== savedProfile.baseUrl ||
    draft.apiKey !== savedProfile.apiKey ||
    draft.modelId !== savedProfile.modelId ||
    Boolean(draft.supportsVision) !== Boolean(savedProfile.supportsVision) ||
    Boolean(draft.isDefaultText) !== Boolean(savedProfile.isDefaultText) ||
    Boolean(draft.isDefaultVision) !== Boolean(savedProfile.isDefaultVision)
  )
}

export function upsertModelDraft(
  drafts: Record<string, SaveModelProfileInput>,
  key: string,
  nextForm: SaveModelProfileInput,
  savedProfiles: ModelProfile[]
): Record<string, SaveModelProfileInput> {
  const next: Record<string, SaveModelProfileInput> = { ...drafts }
  const savedById = new Map(savedProfiles.map((p) => [p.id, p]))

  // If this draft newly claims default text/vision, keep exclusivity consistent across other in-modal drafts
  if (nextForm.isDefaultText) {
    for (const [otherKey, otherDraft] of Object.entries(next)) {
      if (otherKey !== key && otherDraft.isDefaultText) {
        next[otherKey] = { ...otherDraft, isDefaultText: false }
      }
    }
  }
  if (nextForm.isDefaultVision && nextForm.supportsVision) {
    for (const [otherKey, otherDraft] of Object.entries(next)) {
      if (otherKey !== key && otherDraft.isDefaultVision) {
        next[otherKey] = { ...otherDraft, isDefaultVision: false }
      }
    }
  }

  const savedTarget = key === NEW_MODEL_DRAFT_KEY ? null : savedById.get(key)
  if (isModelDraftDirty(nextForm, savedTarget)) {
    next[key] = { ...nextForm }
  } else {
    delete next[key]
  }

  // Prune any other existing drafts that reverted to their saved values
  for (const [otherKey, otherDraft] of Object.entries(next)) {
    if (otherKey === NEW_MODEL_DRAFT_KEY) continue
    const savedOther = savedById.get(otherKey)
    if (!savedOther || !isModelDraftDirty(otherDraft, savedOther)) {
      delete next[otherKey]
    }
  }

  return next
}

export function resolveFormForSelection(
  drafts: Record<string, SaveModelProfileInput>,
  targetId: string | null,
  savedProfiles: ModelProfile[],
  fallbackNewForm: SaveModelProfileInput
): SaveModelProfileInput {
  if (!targetId) {
    return drafts[NEW_MODEL_DRAFT_KEY]
      ? { ...drafts[NEW_MODEL_DRAFT_KEY] }
      : { ...fallbackNewForm }
  }
  if (drafts[targetId]) {
    return { ...drafts[targetId] }
  }
  const found = savedProfiles.find((p) => p.id === targetId)
  return found ? profileToModelForm(found) : { ...fallbackNewForm }
}

export function collectDirtyDraftsToSave(
  drafts: Record<string, SaveModelProfileInput>,
  activeKey: string,
  activeForm: SaveModelProfileInput,
  savedProfiles: ModelProfile[]
): Array<{ key: string; payload: SaveModelProfileInput }> {
  const savedById = new Map(savedProfiles.map((p) => [p.id, p]))
  const toSave: Array<{ key: string; payload: SaveModelProfileInput }> = []
  const seenKeys = new Set<string>()

  // 1. Collect all dirty existing-profile drafts first (excluding active so active saves last and wins defaults if needed)
  for (const [key, draft] of Object.entries(drafts)) {
    if (key === activeKey || key === NEW_MODEL_DRAFT_KEY) continue
    const saved = savedById.get(key)
    if (!saved) continue
    if (!isModelDraftDirty(draft, saved)) continue
    if (!draft.name.trim() || !draft.baseUrl.trim() || !draft.modelId.trim()) continue
    toSave.push({ key, payload: { ...draft, id: key } })
    seenKeys.add(key)
  }

  // 2. Always include active form when valid (supports saving active edits or confirming new model)
  if (
    !seenKeys.has(activeKey) &&
    activeForm.name.trim() &&
    activeForm.baseUrl.trim() &&
    activeForm.modelId.trim()
  ) {
    const isNew = activeKey === NEW_MODEL_DRAFT_KEY
    const saved = isNew ? null : savedById.get(activeKey)
    if (isNew || toSave.length === 0 || isModelDraftDirty(activeForm, saved)) {
      toSave.push({
        key: activeKey,
        payload: { ...activeForm, id: isNew ? undefined : activeKey }
      })
    }
  }

  return toSave
}
