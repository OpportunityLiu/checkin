export function resolveLocale(value: string | undefined) {
  try {
    return new Intl.Locale(value?.trim() || 'zh-CN').toString()
  } catch {
    throw new Error('LOCALE 无效，请使用 BCP 47 语言标签，例如 zh-CN、en-US 或 ja-JP')
  }
}

export const browserLocale = resolveLocale(process.env.LOCALE)
