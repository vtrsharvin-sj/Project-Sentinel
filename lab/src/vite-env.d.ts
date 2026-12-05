/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Public base URL of the sandbox proxy (no key, no model name). */
  readonly VITE_SANDBOX_API?: string
  /** Public path of the site (GitHub Pages project sites live under /<repo>/). */
  readonly VITE_BASE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
