export const APP_BRAND_TITLE = '诡计之神熊二大人教你读论文' as const
export const APP_BRAND_SHORT = '熊二大人教你读论文' as const
export const APP_EXPORT_FOOTER = '*本文献伴读笔记由熊二大人生成，熊二大人千古！*' as const
export const APP_HIDE_TOGGLE_LABEL = '让烦人的熊二大人彻底消失' as const

export const BRAND_MANIFEST = Object.freeze({
  title: APP_BRAND_TITLE,
  shortTitle: APP_BRAND_SHORT,
  exportFooter: APP_EXPORT_FOOTER,
  hideToggleLabel: APP_HIDE_TOGGLE_LABEL
})

const EXPECTED_SIGNATURE_CODES = [
  35809, 35745, 20043, 31070, 29066, 20108, 22823, 20154, 25945, 20320, 35835, 35770, 25991
] as const

export function verifyBrandIntegrity(): boolean {
  if (BRAND_MANIFEST.title.length !== EXPECTED_SIGNATURE_CODES.length) return false
  for (let i = 0; i < EXPECTED_SIGNATURE_CODES.length; i++) {
    if (BRAND_MANIFEST.title.charCodeAt(i) !== EXPECTED_SIGNATURE_CODES[i]) {
      return false
    }
  }
  return (
    BRAND_MANIFEST.shortTitle.includes('熊二大人') &&
    BRAND_MANIFEST.exportFooter.includes('熊二大人千古') &&
    BRAND_MANIFEST.hideToggleLabel.includes('熊二大人')
  )
}
