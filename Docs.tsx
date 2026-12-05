/**
 * @file docs/Docs.tsx
 * @description <view-docs> — the English-only docs portal route.
 *
 * Renders the docs/reports/coverage/src manifest as a browsable portal:
 * recursive treeview, editable breadcrumbs, generated folder artwork,
 * on-demand file payloads (/docs-content/*.json) rendered as HTML — plus
 * the WebGL nav backdrop and the copy-protection layer on
 * source-code pages.
 *
 * The manifest comes from `virtual:docs-manifest` (build-time scan); file
 * payloads arrive lazily so thousands of documents never load at once.
 */

import { ARIA_ATTRS } from '@core/tokens/attrs/aria.js'
import { ATTR_VALUES } from '@core/tokens/attrs/values.js'
import { READER_CLASSES } from '@core/tokens/classes/reader.js'
import { DATA_ATTRS } from '@core/tokens/attrs/data.js'
import { DOCS_CLASSES } from '@core/tokens/classes/docs.js'
import { HTML_TAGS } from '@core/tokens/elements/html.js'
import { VIEW_TAGS } from '@core/tokens/elements/views.js'
import { DOCS_IDS } from '@core/tokens/ids/docs.js'
import { KEYS } from '@core/tokens/primitives.js'
import { ROUTE_PATHS } from '@core/tokens/routes/paths.js'
import { DOCS_SELECTORS } from '@core/tokens/selectors/docs.js'
import { CHAR_STRINGS } from '@core/tokens/strings/chars.js'
import { DOCS_LOADER_PCT, DOCS_STRINGS } from '@core/tokens/strings/docs.js'
import { BaseComponent } from '@core/Component.js'
import store from '@core/store.js'
import { componentText } from '@core/locale/ui-text.js'
import { devWarn } from '@core/devlog.js'
import { generateDocsSchema, setRobotsMeta, updateJsonLd } from '@core/utils/schema.js'
import { fitSeoText, SEO_TITLE_MAX, toMetaDescription } from '@core/utils/string.js'
import { setMetaDescription } from '@core/router/navigate.js'
import { isPlainClick } from '@core/utils/dom.js'
import { BASE_TITLE } from '@core/tokens/routes.js'
import router from '@core/router/router.js'
import type { RouteDescriptor } from '@core/router/router.js'
import {
  getDocsManifest,
  resolveDocsPath,
  fetchDocsFile,
  isSourceRoot,
  fileIdRoot,
  docsGroups,
  docsGroupParent,
  type DocsNode,
  type DocsFilePayload,
} from './manifest.js'
import { CLIPBOARD_EVENTS, MOUSE_EVENTS, PRINT_EVENTS } from '@core/tokens/events/dom.js'
import { renderDocs } from './render.js'
import { mountDocsGlStrip, type DocsGlHandle } from './gl-strip.js'
import { attachCopyGuard, type GuardDisposer } from './copy-guard.js'
import { attachCoverageNav } from './coverage-nav.js'
import { renderMermaidBlocks, renderMermaidBlocksForPrint } from './mermaid.js'
import { trackPrintJob } from '@core/utils/print/print.js'
import { dismissDocsLoader, updateDocsLoader } from './loader.js'
import docsStyles from './docs.scss?tiers'

/**
 * Document-title composition for a docs node — short file/folder names get
 * the archive context instead of standing alone, and long source filenames
 * cut inside the SERP budget before the brand suffix.
 * @param pageName Manifest node display name.
 * @returns Fitted document title.
 */
const docsTitleFor = (pageName: string): string => {
  const context = `${DOCS_STRINGS.TITLE_CONTEXT} ${CHAR_STRINGS.PIPE_SEP} ${BASE_TITLE}`
  const budget = SEO_TITLE_MAX - context.length - 3

  return `${fitSeoText(pageName, budget)} ${CHAR_STRINGS.PIPE_SEP} ${context}`
}

/**
 * Meta description for a docs node — names the exact node and its archive
 * path so generated directory/file pages never inherit a one-word snippet.
 * @param docsPath Manifest-relative route path.
 * @param pageName Manifest node display name.
 * @returns Plain-text description inside the SERP budget.
 */
const docsDescriptionFor = (docsPath: string, pageName: string): string => {
  const location = docsPath ? ` at /${docsPath}` : CHAR_STRINGS.EMPTY

  return toMetaDescription(
    `${DOCS_STRINGS.META_DESCRIPTION_PREFIX} ${pageName}${location} ${DOCS_STRINGS.META_DESCRIPTION_SUFFIX}`
  )
}

/**
 * The ViewDocs — docs portal route element.
 */
export class ViewDocs extends BaseComponent {
  /** Current '/docs/<path>' suffix from the route param. */
  docsPath: string = CHAR_STRINGS.EMPTY

  /** Resolved manifest node for docsPath (null at the portal root). */
  node: DocsNode | null = null

  /** Open file payload state. */
  filePayload: DocsFilePayload | null = null

  /** File fetch in flight. */
  fileLoading = false

  /** Dirs the treeview shows expanded. */
  private _openDirs = new Set<string>()

  /** Mobile nav-panel open state (the tree collapses under a toggle <1024). */
  navOpen = false

  /**
   * Path whose tree/grid button regains focus after the next re-render —
   * arrow-key expand/collapse re-creates the DOM, so focus would
   * otherwise drop to the body.
   */
  private _focusPath: string | null = null

  /**
   * The treeview's roving tab stop — path of the single tabindex="0"
   * row. APG trees take ONE tab stop: Tab enters the widget once,
   * arrows move inside it. Every other row carries tabindex="-1" so
   * keyboard users aren't forced through thousands of links.
   */
  private _treeTabPath: string | null = null

  private _guardDispose: GuardDisposer | null = null

  private _glHandle: DocsGlHandle | null = null

  private _glCanvas: HTMLCanvasElement | null = null

  /** Document-level istanbul key-nav disposer while a report is open. */
  private _covNavDispose: (() => void) | null = null

  /**
   * `true` while the print mirror was created on demand (dev sessions
   * ship no prerendered `article.reader-content`) — the afterprint pass
   * removes it so no stray parked article outlives the print pass.
   */
  private _mirrorCreated = false

  /**
   * Boot-loader lifecycle — the overlay stays up until the portal's first
   * usable state: manifest resolved and any in-flight file payload
   * settled. Mirrors the space playground's `_earthReady` contract.
   */
  _docsReady = false

  /** Current boot stage copy + percent rendered inside the loader. */
  _loaderMsg: string = DOCS_STRINGS.LOADER_MSG_INIT
  _loaderPct = 0

  constructor() {
    super(docsStyles)
  }

  /** Section nodes parenting the manifest roots — memoized; the group
   *  rows seed open so the grouped tree lands with its members visible
   *  like the flat list it replaced. */
  private _sectionNodes: DocsNode[] | null = null

  /** Manifest roots grouped under the four section nodes for the
   *  treeview and the portal-root grid. */
  rootsAsNodes(): DocsNode[] {
    if (!this._sectionNodes) {
      this._sectionNodes = docsGroups()

      for (const g of this._sectionNodes) {
        this._openDirs.add(g.path)
      }
    }

    return this._sectionNodes
  }

  /** ISO generated stamp shown under the title. */
  generatedAt(): string {
    return getDocsManifest().generated
  }

  /** Whether a dir path is expanded in the treeview. */
  isDirOpen(path: string): boolean {
    return this._openDirs.has(path)
  }

  /**
   * Roving tabindex for a rendered tree row — '0' only on the current
   * tab-stop path so the treeview exposes exactly one Tab entry per the
   * ARIA treeview pattern (IBM widget_tabbable_single).
   * @param path Manifest path of the row being rendered.
   */
  treeTabIndex(path: string): string {
    return path === this._treeTabPath ? ATTR_VALUES.TABINDEX_ZERO : ATTR_VALUES.NEGATIVE_TABINDEX
  }

  /**
   * Focus landed on a tree row (arrow move, click-focus, or the
   * _focusPath restore): make it the widget's single tab stop by
   * flipping tabindex across the live rows — an attribute flip, not a
   * re-render, so focus never churns mid-gesture.
   * @param path Manifest path of the focused row.
   */
  treeFocusItem(path: string): void {
    this._treeTabPath = path

    for (const btn of this._treeButtons()) {
      btn.setAttribute(
        ARIA_ATTRS.TABINDEX,
        btn.getAttribute(DATA_ATTRS.DATA_PATH) === path
          ? ATTR_VALUES.TABINDEX_ZERO
          : ATTR_VALUES.NEGATIVE_TABINDEX
      )
    }
  }

  /** Whether the open file sits under a protected source-module root. */
  isProtectedView(): boolean {
    return (
      this.filePayload !== null && isSourceRoot(fileIdRoot(this.node?.id || CHAR_STRINGS.EMPTY))
    )
  }

  /** Localized toast copy for the copy guard — componentText already English-falls-back. */
  private _toastText = (): string =>
    String(componentText(`${DOCS_STRINGS.CMS_COMPONENT}.copyToast`))

  /**
   * Navigates within the portal — a bare path resolves against /docs.
   * @param subPath Manifest-relative path ('' → portal root).
   */
  navigateDocs(subPath: string): void {
    void router.push(
      subPath ? `${ROUTE_PATHS.DOCS}${CHAR_STRINGS.SLASH}${subPath}` : ROUTE_PATHS.DOCS
    )
  }

  /**
   * Grid/tree click — dirs toggle expansion AND navigate so the grid lands
   * on the folder; files navigate straight to their file route.
   * Section-group nodes have no route — they only toggle disclosure.
   */
  pickNode(node: DocsNode): void {
    if (node.group) {
      this.toggleDir(node.path)

      return
    }

    if (node.type === 'dir') this._openDirs.add(node.path)

    this.navigateDocs(node.path)
  }

  /**
   * Tree-row click — clicking an already-expanded dir collapses it (and,
   * when the viewer sits inside that folder, navigates back to its parent
   * so the page state matches the collapsed tree); a closed dir expands
   * and navigates; files navigate.
   */
  pickTreeNode(node: DocsNode): void {
    if (node.type !== 'dir' || !this._openDirs.has(node.path)) {
      this.pickNode(node)

      return
    }

    this._openDirs.delete(node.path)

    const inside =
      this.docsPath === node.path || this.docsPath.startsWith(`${node.path}${CHAR_STRINGS.SLASH}`)

    if (inside) {
      const parent = node.path.split(CHAR_STRINGS.SLASH).slice(0, -1).join(CHAR_STRINGS.SLASH)

      this.navigateDocs(parent)
    } else {
      this._updateDom()
    }
  }

  /**
   * Back button — navigates to the file's parent folder (or the root).
   * A non-source index.html IS the folder's open state: its parent dir
   * re-opens it on entry (_applyPath), so back must climb past the
   * owning dir to the grandparent — otherwise the button loops on the
   * same file. Under source roots index.html is a plain file: one level.
   */
  closeFile(): void {
    const segments = this.docsPath.split(CHAR_STRINGS.SLASH)

    const isAutoIndex =
      this.node?.type === 'file' &&
      this.node.name === DOCS_STRINGS.INDEX_FILE &&
      !isSourceRoot(segments[0] as string)

    const parent = segments.slice(0, isAutoIndex ? -2 : -1).join(CHAR_STRINGS.SLASH)

    this.navigateDocs(parent)
  }

  /** Mobile "browse" toggle — shows/hides the tree panel on small screens. */
  toggleNav(): void {
    this.navOpen = !this.navOpen

    this._updateDom()
  }

  /** Expands or collapses a dir in place (keyboard left/right) without navigating. */
  toggleDir(path: string): void {
    if (this._openDirs.has(path)) this._openDirs.delete(path)
    else this._openDirs.add(path)

    this._focusPath = path

    this._updateDom()
  }

  /**
   * Visible tree buttons in DOM order — the arrow-key cursor space for
   * the treeview pattern (only rendered rows exist, so collapsed
   * subtrees are naturally skipped).
   */
  private _treeButtons(): HTMLButtonElement[] {
    return this.$$(DOCS_SELECTORS.TREE_ITEM) as HTMLButtonElement[]
  }

  /**
   * ARIA treeview keys on the nav: ↑/↓ move between visible rows, → opens
   * a closed dir (or descends into an open one), ← closes an open dir (or
   * focuses the parent). The rows are anchors now — Enter activates
   * natively, Space is routed to a click since anchors don't activate on
   * Space like buttons do.
   */
  onTreeKey(e: KeyboardEvent): void {
    const btn = e.target as HTMLButtonElement

    const items = this._treeButtons()

    const idx = items.indexOf(btn)

    if (idx < 0) return

    // Rendered rows always carry data-path (see render.ts tree builder) —
    // the cast documents that contract instead of a dead `|| ''` fallback.
    const path = btn.getAttribute(DATA_ATTRS.DATA_PATH) as string

    if (e.key === KEYS.SPACE) {
      // Anchors don't fire on Space — reroute to the click handler so
      // keyboard activation matches the old button semantics.
      e.preventDefault()

      btn.click()
    } else if (e.key === KEYS.ARROW_DOWN) {
      e.preventDefault()

      items[idx + 1]?.focus()
    } else if (e.key === KEYS.ARROW_UP) {
      e.preventDefault()

      items[idx - 1]?.focus()
    } else if (e.key === KEYS.ARROW_RIGHT) {
      e.preventDefault()

      const expanded = btn.getAttribute(ARIA_ATTRS.ARIA_EXPANDED) === 'true'

      if (btn.hasAttribute(ARIA_ATTRS.ARIA_EXPANDED) && !expanded) {
        this.toggleDir(path)
      } else {
        items[idx + 1]?.focus()
      }
    } else if (e.key === KEYS.ARROW_LEFT) {
      e.preventDefault()

      const expanded = btn.getAttribute(ARIA_ATTRS.ARIA_EXPANDED) === 'true'

      if (expanded) {
        this.toggleDir(path)
      } else {
        // Focus the parent dir row — the nearest previous button whose
        // path is the current one's parent segment; section members climb
        // to their group row (their real path parent is not a rendered
        // row, e.g. 'src' → 'group/source', 'docs/sassdoc' → 'group/docs').
        const parentPath = path.split(CHAR_STRINGS.SLASH).slice(0, -1).join(CHAR_STRINGS.SLASH)

        const parent =
          items.find((b) => (b.getAttribute(DATA_ATTRS.DATA_PATH) as string) === parentPath) ||
          items.find(
            (b) => (b.getAttribute(DATA_ATTRS.DATA_PATH) as string) === docsGroupParent(path)
          )

        parent?.focus()
      }
    }
  }

  /**
   * Arrow-key roving on the folder grid — ←/→/↑/↓ step between cards in
   * DOM order (the grid's column count is layout-derived, so linear
   * traversal is the robust choice on every breakpoint).
   */
  onGridKey(e: KeyboardEvent): void {
    const btn = e.target as HTMLButtonElement

    if (!btn.classList.contains(DOCS_CLASSES.DOCS_CARD)) return

    const cards = this.$$(DOCS_SELECTORS.CARD) as HTMLButtonElement[]

    // The event target carries the card class, so it's necessarily inside
    // this shadow root — indexOf can't fail on the same selector set.
    const idx = cards.indexOf(btn)

    const delta =
      e.key === KEYS.ARROW_RIGHT || e.key === KEYS.ARROW_DOWN
        ? 1
        : e.key === KEYS.ARROW_LEFT || e.key === KEYS.ARROW_UP
          ? -1
          : 0

    if (!delta) return

    e.preventDefault()

    cards[idx + delta]?.focus()
  }

  /**
   * Host-level keys — Escape backs out of the open file (or closes the
   * mobile nav panel) without leaving the portal.
   */
  onViewKey(e: KeyboardEvent): void {
    if (e.key !== KEYS.ESCAPE) return

    if (this.filePayload) {
      this.closeFile()
    } else if (this.navOpen) {
      this.navOpen = false

      this._updateDom()
    }
  }

  /**
   * Editable-breadcrumb commit — Enter navigates to the typed path,
   * Escape restores the input to the live path.
   */
  onCrumbKey(e: KeyboardEvent): void {
    const input = e.target as HTMLInputElement

    if (e.key === KEYS.ENTER) {
      this.navigateDocs(input.value.trim().replace(/^\//u, CHAR_STRINGS.EMPTY))

      input.blur()
    } else if (e.key === KEYS.ESCAPE) {
      // Restore the rendered form — the input always shows '/<path>' so
      // the portal root reads as '/' (this level IS the root).
      input.value = `${CHAR_STRINGS.SLASH}${this.docsPath}`

      input.blur()
    }
  }

  /**
   * Same-tag navigation (file → sibling): resolves the new path without
   * tearing down GL/observability state.
   */
  onRouteParamChange(to?: RouteDescriptor): void {
    this._applyPath(to?.params?.docsPath || CHAR_STRINGS.EMPTY)
  }

  /** Lifecycle: store sub + path resolution + guards. */
  override onMounted(): void {
    this.subscribe(store)

    this._updateLoader(DOCS_STRINGS.LOADER_MSG_MANIFEST, DOCS_LOADER_PCT.MANIFEST)

    this._applyPath(router.currentRoute?.params?.docsPath || CHAR_STRINGS.EMPTY)

    this._guardDispose = attachCopyGuard(
      this.shadowRoot as ShadowRoot,
      () => this.isProtectedView(),
      () => this.docsPath,
      this._toastText
    )

    window.addEventListener(PRINT_EVENTS.PREPARE, this._onPrintPrepare)
    window.addEventListener(CLIPBOARD_EVENTS.AFTER_PRINT, this._onAfterPrint)
  }

  /**
   * The printable mirror — the prerendered `article.reader-content` in
   * production, created on demand in dev. A created mirror is flagged so
   * the unprepared pass removes the element instead of just emptying it.
   */
  private _printMirror(): HTMLElement {
    let article = document.querySelector<HTMLElement>(
      `${HTML_TAGS.ARTICLE}.${READER_CLASSES.CONTENT}`
    )

    if (!article) {
      article = document.createElement(HTML_TAGS.ARTICLE)
      article.className = READER_CLASSES.CONTENT
      document.body.appendChild(article)

      this._mirrorCreated = true
    }

    return article
  }

  /**
   * Returns the mirror to its unprepared state: a created (dev) article
   * leaves the DOM outright; a prerendered one drops the prepared marker
   * and its cloned content so the `:empty` rule parks it again and #app
   * prints the live view on the next pass.
   */
  private _unprepareMirror = (): void => {
    const article = document.querySelector(`${HTML_TAGS.ARTICLE}.${READER_CLASSES.CONTENT}`)

    if (!article) return

    if (this._mirrorCreated) {
      article.remove()

      this._mirrorCreated = false

      return
    }

    article.removeAttribute(DATA_ATTRS.PRINT_DOC)
    article.replaceChildren()
  }

  /**
   * Print-prepare answer — the print adapter fires `printprepare` before
   * its media walk so the selected page's rendered form (mermaid SVG
   * diagrams, istanbul tables) lands in the reader mirror, which the
   * print sheet then treats as the document: `data-print-doc` marks it
   * authoritative and #app steps aside. With no page open the mirror is
   * left unprepared — the portal's light card grid prints instead.
   * Cloned canvases are dead buffers and get stripped — the live
   * canvases inject their own captured stills during the walk.
   */
  private _onPrintPrepare = (): void => {
    // Any earlier prepared state on this view is stale for this pass —
    // unpreparing first keeps the mirror single-source.
    this._unprepareMirror()

    // Protected source views never print — the exfiltration guard blanks
    // the live viewer via @media print, and the emitted mirror carries the
    // same source payload, so it can't reach the print pass either. Instead
    // of a literal blank sheet the mirror carries the localized guard
    // notice — the press output still reads as a deliberate result. The
    // check reads the node (not the payload) so a print fired before the
    // fetch lands is still guarded.
    if (this.node && isSourceRoot(fileIdRoot(this.node.id || CHAR_STRINGS.EMPTY))) {
      const article = this._printMirror()

      const note = document.createElement(HTML_TAGS.P)

      note.textContent = this._toastText()

      article.setAttribute(DATA_ATTRS.PRINT_DOC, ATTR_VALUES.EMPTY)

      article.replaceChildren(note)

      return
    }

    const box = this.$(DOCS_SELECTORS.CONTENT)

    if (!box?.childElementCount) return

    const article = this._printMirror()

    const clone = box.cloneNode(true) as HTMLElement

    clone.querySelectorAll(HTML_TAGS.CANVAS).forEach((c) => c.remove())

    article.setAttribute(DATA_ATTRS.PRINT_DOC, ATTR_VALUES.EMPTY)

    article.replaceChildren(...Array.from(clone.childNodes))

    // Diagrams can't print as cloned — the screen-palette SVGs are
    // unreadable on paper and blocks still mid-render carry loader
    // text. Re-render each from its stashed source with the paper
    // theme; the tracked job lands before the gated walk, while the
    // synchronous beforeprint path keeps the clone it already made.
    trackPrintJob(renderMermaidBlocksForPrint(article))
  }

  /** Afterprint answer — unprepared the mirror so the next print (on any
   *  view) never reads a stale docs document. */
  private _onAfterPrint = (): void => {
    this._unprepareMirror()
  }

  /** Lifecycle: (re)mounts the GL strip and viewer content. */
  override onUpdated(): void {
    const glCanvas = this.$(`#${DOCS_IDS.GL}`) as HTMLCanvasElement | null

    if (glCanvas && glCanvas !== this._glCanvas) {
      this._glHandle?.destroy()

      this._glCanvas = glCanvas
      this._glHandle = mountDocsGlStrip(glCanvas, this)

      if (!this._glHandle) {
        this.classList.add(DOCS_CLASSES.DOCS_GL_FALLBACK)
      }
    }

    // Arrow-key expand/collapse re-creates the DOM — put focus back on
    // the row that was being driven so ↑/↓ continue from there.
    if (this._focusPath) {
      const focusPath = this._focusPath

      this._focusPath = null

      const target = this._treeButtons().find(
        (b) => (b.getAttribute(DATA_ATTRS.DATA_PATH) as string) === focusPath
      )

      target?.focus()
    }

    // Roving-tabstop guarantee — first render (null _treeTabPath) and a
    // collapse that hid the stop both leave every row at tabindex="-1";
    // promote the first rendered row so the tree always keeps one Tab
    // entry instead of becoming unreachable by keyboard.
    const treeItems = this._treeButtons()

    if (treeItems.length && !treeItems.some((b) => b.tabIndex === 0)) {
      this._treeTabPath = treeItems[0].getAttribute(DATA_ATTRS.DATA_PATH) as string

      treeItems[0].setAttribute(ARIA_ATTRS.TABINDEX, ATTR_VALUES.TABINDEX_ZERO)
    }

    this._renderFilePayload()

    this._syncLoader()
  }

  /** Mirrors a boot stage into the loader overlay (delegates to loader.ts). */
  _updateLoader(msg: string, pct: number): void {
    updateDocsLoader(this, msg, pct)
  }

  /** Fades + removes the loader overlay (delegates to loader.ts). */
  _dismissLoader(): void {
    dismissDocsLoader(this)
  }

  /**
   * Advances or dismisses the boot loader based on the just-rendered
   * state: a file fetch in flight reports the file stage and waits;
   * anything else means the portal is usable — mark ready, report the
   * final stage, and fade the overlay out. A failed payload fetch (null)
   * still counts as settled so the loader can never strand the page.
   */
  private _syncLoader(): void {
    if (this._docsReady) return

    if (this.fileLoading) {
      this._updateLoader(DOCS_STRINGS.LOADER_MSG_FILE, DOCS_LOADER_PCT.FILE)

      return
    }

    this._updateLoader(DOCS_STRINGS.LOADER_MSG_READY, DOCS_LOADER_PCT.READY)

    this._docsReady = true

    this._dismissLoader()
  }

  /** Lifecycle: disposes guard + GL surfaces. */
  override onDestroy(): void {
    this._guardDispose?.()

    this._guardDispose = null

    this._covNavDispose?.()

    this._covNavDispose = null

    window.removeEventListener(PRINT_EVENTS.PREPARE, this._onPrintPrepare)
    window.removeEventListener(CLIPBOARD_EVENTS.AFTER_PRINT, this._onAfterPrint)

    this._unprepareMirror()

    this._glHandle?.destroy()

    this._glHandle = null
    this._glCanvas = null

    // The docs JSON-LD graph is page-scoped, but the nav pipeline emits
    // the next route's graph BEFORE this element disconnects — clearing
    // here would wipe the incoming route's head data, so the node is
    // simply overwritten by syncDocumentHead on every navigation.
  }

  /**
   * Applies a docsPath: resolves the manifest node, auto-expands the
   * ancestor dirs in the treeview, syncs the page title + JSON-LD graph
   * (BreadcrumbList + TechArticle/CollectionPage), noindexes unresolved
   * paths, and kicks the lazy file fetch.
   * @param docsPath Manifest-relative docs path.
   */
  private _applyPath(docsPath: string): void {
    this.node = resolveDocsPath(docsPath)

    const publicPath = this.node?.path || docsPath

    this.docsPath = publicPath

    setRobotsMeta(Boolean(docsPath && !this.node))

    const pageName = this.node?.name || DOCS_STRINGS.TITLE

    document.title = docsTitleFor(pageName)

    const description = docsDescriptionFor(publicPath, pageName)

    setMetaDescription(description)

    updateJsonLd(generateDocsSchema(publicPath, this.node, description))

    // Auto-expand ancestor dirs so the tree lands open on the current path.
    const segments = publicPath.split(CHAR_STRINGS.SLASH).filter(Boolean)

    segments.slice(0, -1).forEach((_seg, i) => {
      this._openDirs.add(segments.slice(0, i + 1).join(CHAR_STRINGS.SLASH))
    })

    // Section rows are not path ancestors — a routed member ('src/x',
    // 'docs/sassdoc') still needs its group row open to stay visible.
    const groupPath = docsGroupParent(publicPath)

    if (groupPath) this._openDirs.add(groupPath)

    // Folders carrying an index.html auto-open it (e.g. the sassdoc
    // report) — except under source-module roots, which stay browsable
    // source trees. A dir node only resolves from a non-empty docsPath,
    // so segments[0] is necessarily set here — the cast documents that
    // invariant instead of a dead `|| ''` fallback.
    if (this.node?.type === 'dir' && !isSourceRoot(segments[0] as string)) {
      // scan.mjs only emits dirs with children — the cast documents that
      // manifest invariant (an empty dir would never reach this branch).
      const index = (this.node.children as DocsNode[]).find(
        (c) => c.type === 'file' && c.name === DOCS_STRINGS.INDEX_FILE
      )

      if (index) {
        this.navigateDocs(`${publicPath}${CHAR_STRINGS.SLASH}${index.name}`)

        return
      }
    }

    if (this.node?.type === 'file' && this.node.id) {
      this._loadFile(this.node.id)
    } else {
      this.filePayload = null
      this.fileLoading = false
    }

    this._updateDom()
  }

  /** Lazy file payload fetch → state → innerHTML paint in onUpdated. */
  private _loadFile(id: string): void {
    this.fileLoading = true
    this.filePayload = null

    this._updateDom()

    // fetchDocsFile resolves null on failure — the payload state is the
    // only outcome, so there is no rejection path to handle here.
    void fetchDocsFile(id).then((payload) => {
      this.fileLoading = false
      this.filePayload = payload

      if (!payload) devWarn('docs payload fetch failed for', id)

      this._updateDom()
    })
  }

  /**
   * Paints the open payload — media data-URL for images, rendered HTML
   * for everything else (markdown, JSON trees, sanitized html reports,
   * code blocks). innerHTML (not the JSX sanitizer) because payloads are
   * build-time generated markup that needs <pre>/<table>/<style> intact.
   */
  private _renderFilePayload(): void {
    const box = this.$(DOCS_SELECTORS.CONTENT)

    if (!box || !this.filePayload) return

    const payload = this.filePayload

    if (payload.format === 'media') {
      // Oversized binaries carry media:null — show the GitHub pointer.
      const img = document.createElement(HTML_TAGS.IMG)

      if (payload.media) {
        img.src = payload.media
        img.alt = payload.name

        box.replaceChildren(img)
      } else {
        box.textContent = DOCS_STRINGS.MEDIA_UNAVAILABLE
      }

      return
    }

    if (payload.html !== null && payload.html !== undefined) {
      box.innerHTML = payload.html

      // Lazy diagram + report-keyboard wiring — mermaid blocks render
      // into themed SVGs; istanbul reports get their n/j/b/p/k uncovered
      // -block navigation back (the sanitizer strips their helper script).
      void renderMermaidBlocks(box as HTMLElement)

      this._covNavDispose?.()

      this._covNavDispose = attachCoverageNav(box as HTMLElement)

      // The content box is recreated by every _updateDom (replaceChildren),
      // so no re-wire guard is needed — the listener always lands fresh.
      box.addEventListener(MOUSE_EVENTS.CLICK, this._onContentLink)
    }
  }

  /**
   * Intercepts anchor clicks inside painted payload HTML — relative links
   * inside reports (istanbul `../index.html`, sibling file pages) resolve
   * against the current /docs route and stay inside the SPA; hash and
   * external links pass through untouched.
   */
  private _onContentLink = (e: Event): void => {
    const anchor = (e.target as HTMLElement).closest?.(DOCS_SELECTORS.CONTENT_LINK)

    if (!anchor) return

    // CONTENT_LINK selects `a[href]` only — the matched anchor always
    // carries the attribute, so the cast documents the selector contract.
    const href = anchor.getAttribute('href') as string

    if (!href || href.startsWith(CHAR_STRINGS.HASH)) return

    const url = new URL(href, window.location.href)

    const docsPrefix = `${ROUTE_PATHS.DOCS}${CHAR_STRINGS.SLASH}`

    if (!url.pathname.startsWith(docsPrefix)) return

    // Modified/middle clicks keep native anchor semantics (new tab).
    if (!isPlainClick(e)) return

    e.preventDefault()

    this.navigateDocs(decodeURIComponent(url.pathname.slice(docsPrefix.length)))
  }

  /** JSX template — lives in render.tsx. */
  override render() {
    return renderDocs(this)
  }
}

if (!customElements.get(VIEW_TAGS.VIEW_DOCS)) {
  customElements.define(VIEW_TAGS.VIEW_DOCS, ViewDocs)
}
