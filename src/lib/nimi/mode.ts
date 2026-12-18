export type NimiTextSlotId = 'writing' | 'review' | 'planning'
export type NimiSlotId = NimiTextSlotId | 'embedding'

export interface NimiDeclaredSlotMeta {
  readonly slotId: NimiSlotId
  readonly capability: 'text.generate' | 'text.embed'
  readonly title: string
  readonly description: string
  readonly required: boolean
}

export const NIMI_DECLARED_SLOTS: readonly NimiDeclaredSlotMeta[] = Object.freeze([
  {
    slotId: 'writing',
    capability: 'text.generate',
    title: '正文创作（writing）',
    description: '逐章连写、续写、伴写补全、创意写作与酒馆扮演。',
    required: true,
  },
  {
    slotId: 'review',
    capability: 'text.generate',
    title: '稿件审校（review）',
    description: '连续性检查、错别字校对、节奏诊断与跨卷伏笔审查。',
    required: true,
  },
  {
    slotId: 'planning',
    capability: 'text.generate',
    title: '大纲与整理（planning）',
    description: '设定整理、表格抽取、拆书、取名与辅助规划。',
    required: false,
  },
  {
    slotId: 'embedding',
    capability: 'text.embed',
    title: '语义召回（embedding）',
    description: '可选语义向量检索；未配置时自动平滑回退到关键词检索。',
    required: false,
  },
])

export const NIMI_ROLE_TO_SLOT: Readonly<Record<'create' | 'review' | 'utility', NimiTextSlotId>> = Object.freeze({
  create: 'writing',
  review: 'review',
  utility: 'planning',
})

interface LegacyRuntimeWindowFlags {
  electronStore?: unknown
  __YFE_WEB__?: unknown
  __YFE_GUEST__?: unknown
  __YFE_PORTABLE__?: unknown
  __NIMI_APP_SHELL_BOOTSTRAP__?: unknown
}

let testModeOverride: boolean | null = null

export function setNimiModeForTests(enabled: boolean | null): void {
  testModeOverride = enabled
}

/**
 * 是否运行在 Nimi App 载体（managed-web / Hosted Web / Nimi local dev）。
 *
 * 严格与上游 Electron / Portable / 旧独立 Web 互斥：
 * - Node 单测环境默认 false，既有单测零回归；
 * - 浏览器存在 `#nimi-shell-bootstrap`、`__NIMI_APP_SHELL_BOOTSTRAP__` 或已注册 `nimi-shell` 时为 true。
 */
export function isNimiMode(): boolean {
  if (testModeOverride !== null) return testModeOverride
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  const win = window as unknown as LegacyRuntimeWindowFlags
  if (win.electronStore || win.__YFE_PORTABLE__ || win.__YFE_WEB__ || win.__YFE_GUEST__) {
    return false
  }
  if (win.__NIMI_APP_SHELL_BOOTSTRAP__) return true
  if (document.getElementById('nimi-shell-bootstrap')) return true
  if (typeof customElements !== 'undefined' && Boolean(customElements.get('nimi-shell'))) return true
  return false
}
