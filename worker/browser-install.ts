import { access, constants } from 'node:fs/promises'
import { join } from 'node:path'
import { binaryInfo, CloakBrowserLicenseError, ensureBinary } from 'cloakbrowser'

export function browserCacheDir(dir: string) {
  return process.env.CLOAKBROWSER_CACHE_DIR || join(dir, 'browser-cache')
}

// Only the Worker prepares the browser. Task processes reuse the verified
// cache without checking for upgrades in the middle of a run.
export async function prepareBrowser(dir: string) {
  const external = process.env.CHECKIN_BROWSER_PATH || process.env.CLOAKBROWSER_BINARY_PATH
  if (external) {
    try {
      await access(external, constants.X_OK)
    } catch {
      throw new Error('找不到可执行的本地浏览器，请检查 CHECKIN_BROWSER_PATH')
    }
    return '本地 Chromium'
  }
  if (!process.env.CLOAKBROWSER_LICENSE_KEY?.trim()) {
    throw new Error('请为 Worker 设置 CLOAKBROWSER_LICENSE_KEY')
  }
  process.env.CLOAKBROWSER_CACHE_DIR = browserCacheDir(dir)
  try {
    await ensureBinary()
    const info = binaryInfo()
    if (!info.installed || !info.version) throw new Error()
    return 'CloakBrowser ' + info.version
  } catch (error) {
    // Do not log raw SDK errors, request details or environment variables.
    if (error instanceof CloakBrowserLicenseError) {
      throw new Error('CloakBrowser 授权验证失败，请检查 CLOAKBROWSER_LICENSE_KEY 和网络')
    }
    throw new Error('CloakBrowser 内核下载或校验失败，请检查网络和缓存目录')
  }
}
