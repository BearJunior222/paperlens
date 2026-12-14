import { describe, expect, it } from 'vitest'
import type { ModelProfile, SaveModelProfileInput } from '@shared/types'
import {
  NEW_MODEL_DRAFT_KEY,
  collectDirtyDraftsToSave,
  isModelDraftDirty,
  profileToModelForm,
  resolveFormForSelection,
  upsertModelDraft
} from '../src/shared/model-drafts'

const savedProfiles: ModelProfile[] = [
  {
    id: 'm1',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-1',
    modelId: 'deepseek-chat',
    supportsVision: false,
    isDefaultText: true,
    isDefaultVision: false,
    createdAt: 1
  },
  {
    id: 'm2',
    name: 'GPT-4o',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-2',
    modelId: 'gpt-4o',
    supportsVision: true,
    isDefaultText: false,
    isDefaultVision: true,
    createdAt: 2
  }
]

const emptyNewForm: SaveModelProfileInput = {
  name: '',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  modelId: '',
  supportsVision: true,
  isDefaultText: false,
  isDefaultVision: false
}

describe('ModelSettingsModal in-modal draft lifecycle', () => {
  it('preserves edits across model switches inside Settings and clears dirty mark if reverted', () => {
    let drafts: Record<string, SaveModelProfileInput> = {}

    // Edit Model 1 without saving
    const editedM1 = { ...profileToModelForm(savedProfiles[0]), modelId: 'deepseek-reasoner' }
    drafts = upsertModelDraft(drafts, 'm1', editedM1, savedProfiles)
    expect(isModelDraftDirty(drafts.m1, savedProfiles[0])).toBe(true)

    // Switch to Model 2 -> loads saved Model 2
    const loadedM2 = resolveFormForSelection(drafts, 'm2', savedProfiles, emptyNewForm)
    expect(loadedM2.modelId).toBe('gpt-4o')

    // Switch back to Model 1 -> unsaved edit is automatically preserved!
    const reloadedM1 = resolveFormForSelection(drafts, 'm1', savedProfiles, emptyNewForm)
    expect(reloadedM1.modelId).toBe('deepseek-reasoner')

    // Revert Model 1 back to original value -> dirty draft automatically pruned
    drafts = upsertModelDraft(drafts, 'm1', profileToModelForm(savedProfiles[0]), savedProfiles)
    expect(drafts.m1).toBeUndefined()
  })

  it('keeps default-model exclusivity across drafts and collects all dirty drafts on save', () => {
    let drafts: Record<string, SaveModelProfileInput> = {}

    const editedM1 = { ...profileToModelForm(savedProfiles[0]), name: 'DeepSeek V3', isDefaultText: true }
    drafts = upsertModelDraft(drafts, 'm1', editedM1, savedProfiles)

    const editedM2 = { ...profileToModelForm(savedProfiles[1]), name: 'GPT-4o Vision', isDefaultText: true }
    drafts = upsertModelDraft(drafts, 'm2', editedM2, savedProfiles)

    // Model 2 claiming defaultText clears defaultText on Model 1's draft
    expect(drafts.m1.isDefaultText).toBe(false)
    expect(drafts.m2.isDefaultText).toBe(true)

    const batch = collectDirtyDraftsToSave(drafts, 'm2', editedM2, savedProfiles)
    expect(batch.map((b) => b.key)).toEqual(['m1', 'm2'])
  })

  it('discards all unsaved drafts when Settings closes without saving', () => {
    let drafts: Record<string, SaveModelProfileInput> = {}
    drafts = upsertModelDraft(
      drafts,
      'm1',
      { ...profileToModelForm(savedProfiles[0]), apiKey: 'sk-unsaved' },
      savedProfiles
    )
    drafts = upsertModelDraft(
      drafts,
      NEW_MODEL_DRAFT_KEY,
      { ...emptyNewForm, name: 'Unsaved New', modelId: 'claude-4' },
      savedProfiles
    )

    // Exiting Settings clears drafts completely
    drafts = {}
    const reopenedM1 = resolveFormForSelection(drafts, 'm1', savedProfiles, emptyNewForm)
    const reopenedNew = resolveFormForSelection(drafts, null, savedProfiles, emptyNewForm)
    expect(reopenedM1.apiKey).toBe('sk-1')
    expect(reopenedNew.name).toBe('')
  })
})
