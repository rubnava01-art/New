import type { ProjectFile } from '../types';

/**
 * Content Security Policy injected into every generated preview document as a
 * <meta> tag. The preview inlines the project's own scripts/styles, so those
 * still run (inline is allowed); everything else is tightened down:
 * - no plugins/objects, no nested frames, no workers
 * - no form submissions, no <base> URL hijacking
 * - network for generated code is limited to plain fetches/images/media/fonts
 *
 * script-src/style-src ALSO allow https:/http: sources. Without them the
 * policy silently blocked the very external references the 23-11 fix keeps
 * intact: a <link> or <script> to a CDN stayed in the document but the
 * browser refused to load it, so a project using a CDN library rendered
 * in the preview without its CSS/JS — the preview lied about the project
 * the same way the 23-11 substitution did, only quieter (a console CSP
 * error instead of a missing tag). Allowing network scripts/styles does
 * not widen the trust boundary: in the sandboxed iframe they run with an
 * opaque origin, the same privilege the inline scripts already have, and
 * the sandbox (allow-scripts only, no allow-same-origin) is the isolation
 * — not the CSP. In the "open in new tab" view they run with the same
 * privileges the project's own inline scripts already have there. What
 * stays blocked (frames, workers, forms, objects, <base>) is what the
 * generated code must never be able to do.
 *
 * This matters most for the "open in new tab" view, which — unlike the
 * sandboxed iframe — runs without the iframe sandbox. If the project already
 * ships its own Content-Security-Policy meta tag, it is left untouched.
 */
export const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https: http:",
  "style-src 'unsafe-inline' https: http:",
  'img-src data: blob: https: http:',
  'font-src data: https: http:',
  'media-src data: blob: https: http:',
  'connect-src https: http:',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
].join('; ');

/**
 * Insert the CSP <meta> as early as possible in <head> (CSP meta tags only
 * govern resources parsed after them), or at the top of the document when
 * there is no <head> / <html> tag at all.
 */
export function injectPreviewCsp(html: string): string {
  if (/http-equiv\s*=\s*["']?content-security-policy/gi.test(html)) {
    return html; // project already sets its own policy; respect it
  }
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}" />`;
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    return html.slice(0, at) + '\n' + meta + html.slice(at);
  }
  const htmlMatch = /<html\b[^>]*>/i.exec(html);
  if (htmlMatch) {
    const at = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, at) + `\n<head>\n${meta}\n</head>` + html.slice(at);
  }
  return meta + '\n' + html;
}

/**
 * Message type posted by the in-preview error reporter (see
 * injectErrorReporter) to the app window. The parent PreviewPanel listens
 * for it and verifies the message came from its own preview iframe.
 */
export const PREVIEW_ERROR_MESSAGE_TYPE = 'nest-forge-preview-error';

/**
 * Message type posted by the in-preview heartbeat (see injectErrorReporter)
 * every 2 seconds while the preview's main thread is alive. PreviewPanel
 * uses it as a watchdog: if heartbeats stop, the preview is treated as
 * unresponsive (e.g. a synchronous infinite loop froze it) and the panel
 * offers to reload the iframe, which kills the loop.
 */
export const PREVIEW_HEARTBEAT_MESSAGE_TYPE = 'nest-forge-preview-heartbeat';

/** Shape of one runtime error reported from inside the preview iframe. */
export interface PreviewError {
  kind: 'error' | 'promise';
  message: string;
  lineno: number;
  colno: number;
}

/**
 * Marker comment inside the injected reporter script; used to keep
 * re-processing idempotent.
 */
const REPORTER_MARKER = 'nest-forge-preview-reporter';

/**
 * Inline script that runs inside the preview document and forwards runtime
 * JS errors (window 'error' events and unhandled promise rejections) to the
 * parent app via postMessage, so the preview panel can show diagnostics.
 *
 * Why postMessage: the preview iframe is sandboxed without
 * allow-same-origin, so the app cannot read into it (opaque origin) — but
 * the iframe itself is allowed to postMessage out to its parent.
 *
 * The reporter installs before any project script runs (it is injected at
 * the end of <head>, before the inlined project scripts that
 * buildPreviewHtml appends later in the body), so syntax-time failures in
 * the document are still caught. It only posts when it is actually inside
 * an iframe (window.parent !== window), so "open in new tab" views are not
 * affected. Reporting is capped at 20 errors to survive runaway loops.
 *
 * Heartbeat: the reporter also posts a small heartbeat every 2 seconds.
 * A synchronous infinite loop blocks the preview's main thread, so
 * intervals stop firing — that silence is exactly what PreviewPanel's
 * watchdog detects. (A loop that yields, e.g. via setTimeout recursion,
 * keeps the thread alive and is NOT caught; it also does not freeze the
 * preview, so the user can still hit "Actualizar" manually.)
 */
const REPORTER_SCRIPT =
  `<script>\n` +
  `/* ${REPORTER_MARKER} */\n` +
  `(function () {\n` +
  `  if (window.__nestForgeReporter) return;\n` +
  `  window.__nestForgeReporter = true;\n` +
  `  var errors = [];\n` +
  `  function send() {\n` +
  `    try {\n` +
  `      if (window.parent && window.parent !== window) {\n` +
  `        window.parent.postMessage({ type: '${PREVIEW_ERROR_MESSAGE_TYPE}', errors: errors.slice() }, '*');\n` +
  `      }\n` +
  `    } catch (e) { /* never break the preview itself */ }\n` +
  `  }\n` +
  `  function report(kind, message, lineno, colno) {\n` +
  `    if (errors.length >= 20) return;\n` +
  `    errors.push({ kind: kind, message: String(message).slice(0, 500), lineno: lineno || 0, colno: colno || 0 });\n` +
  `    send();\n` +
  `  }\n` +
  `  window.addEventListener('error', function (ev) {\n` +
  `    report('error', ev.message || 'Error de JavaScript desconocido', ev.lineno, ev.colno);\n` +
  `  });\n` +
  `  window.addEventListener('unhandledrejection', function (ev) {\n` +
  `    var r = ev.reason;\n` +
  `    var msg = r && (r.stack || r.message) ? String(r.stack || r.message) : String(r);\n` +
  `    report('promise', msg, 0, 0);\n` +
  `  });\n` +
  `  setInterval(function () {\n` +
  `    try {\n` +
  `      if (window.parent && window.parent !== window) {\n` +
  `        window.parent.postMessage({ type: '${PREVIEW_HEARTBEAT_MESSAGE_TYPE}' }, '*');\n` +
  `      }\n` +
  `    } catch (e) { /* never break the preview itself */ }\n` +
  `  }, 2000);\n` +
  `})();\n` +
  `</script>`;

/**
 * Insert the error reporter at the end of <head> (after the CSP meta tag,
 * which injectPreviewCsp places at the top of <head> — CSP meta tags only
 * govern scripts parsed after them, and inline scripts are allowed by the
 * preview policy). Falls back to before </body>, then to the end of the
 * document. Skips injection when the marker is already present, and the
 * caller skips the "No index.html" fallback document entirely.
 */
export function injectErrorReporter(html: string): string {
  if (html.includes(REPORTER_MARKER)) return html;
  const headClose = /<\/head\s*>/i.exec(html);
  if (headClose) {
    const at = headClose.index;
    return html.slice(0, at) + '\n' + REPORTER_SCRIPT + '\n' + html.slice(at);
  }
  const bodyClose = /<\/body\s*>/i.exec(html);
  if (bodyClose) {
    const at = bodyClose.index;
    return html.slice(0, at) + '\n' + REPORTER_SCRIPT + '\n' + html.slice(at);
  }
  return html + '\n' + REPORTER_SCRIPT + '\n';
}

/**
 * Resuelve una referencia href/src a un archivo del proyecto, o null cuando
 * no apunta a uno.
 *
 * Antes, la resolución era por BASENAME (`href.split('/').pop()`): un
 * `<link href="https://cdn.example.com/styles.css">` se sustituía por el
 * styles.css local del proyecto y un `<script src="vendor/app.js">` por el
 * app.js local — la librería externa desaparecía de la vista previa sin
 * avisar y el usuario veía su propio CSS/JS en lugar del CDN. Los nombres
 * styles.css y app.js son justo los más comunes en un CDN, así que el
 * choque no era hipotético.
 *
 * Reglas: solo se inlina cuando la referencia es local y coincide EXACTA
 * con un archivo del proyecto (plano, sin carpetas — el validador las
 * rechaza). Se aceptan `styles.css`, `./styles.css`, `/styles.css` (en un
 * despliegue real del ZIP en raíz es el mismo archivo) y con
 * query/fragmento (`styles.css?v=2`). Quedan intactas las URLs con esquema
 * (https:, data:, blob:…), las protocol-relative (`//cdn…`) y las rutas con
 * subcarpetas (`vendor/app.js`), que no existen en el proyecto.
 */
function normalizeLocalRef(ref: string): string | null {
  const clean = ref.split(/[?#]/)[0];
  if (!clean) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return null; // esquema: https:, data:, blob:…
  if (clean.startsWith('//')) return null; // protocol-relative
  const name = clean.replace(/^(?:\/|\.\/)+/, '');
  if (name.includes('/')) return null; // subcarpeta: no existe en el proyecto plano
  return name;
}

function resolveLocalFile(ref: string, byPath: Map<string, string>): string | undefined {
  const name = normalizeLocalRef(ref);
  if (name === null) return undefined;
  return byPath.get(name);
}

/**
 * MIME types for project files that can be embedded as data: URIs in the
 * preview. Only .svg today: it is the only image type the validator
 * allows (validateOps ALLOWED_EXTENSIONS), and SVG is text, so it can
 * live in a ProjectFile's string content. Raster images (.png/.jpg…)
 * cannot exist in a project, so references to them are left untouched.
 */
const IMAGE_MIME: Record<string, string> = {
  '.svg': 'image/svg+xml',
};

/** data: URI for a project image file, or null when it cannot be embedded.
 *
 * When the file is an .svg, its own <image href> references to other
 * project images are rewritten first (see rewriteNestedSvgImageRefs),
 * and so are the url(...) references inside its own <style> blocks and
 * style="…" attributes (see rewriteNestedSvgCssUrls) and the url(...)
 * values of its fill/stroke/clip-path/filter/mask/marker presentation
 * attributes (see rewriteNestedSvgPresentationUrls) — and the
 * <use href="otro.svg#símbolo"> references inside it are inlined
 * into a <defs> of the file itself (see rewriteSvgUseRefs): embedded
 * verbatim, an inner reference would resolve against the data: base
 * and break — the same lie the 30-11 fix removed for inline <svg> in
 * index.html, only one level deeper. `seen` is the chain of files already being
 * embedded on this path: a reference to a file already on it returns
 * null, so the reference is left intact instead of embedding a verbatim
 * copy whose own inner reference would still be broken — an a ↔ b cycle
 * (or a self-reference) terminates instead of recursing forever, and the
 * output stays finite without pointless duplication. The left-intact
 * reference is still broken in that degenerate case — a cycle cannot
 * render correctly anyway — but it must not hang the preview build.
 */
function imageDataUri(
  name: string,
  content: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string> = new Set(),
): string | null {
  const dot = name.lastIndexOf('.');
  const mime = dot >= 0 ? IMAGE_MIME[name.slice(dot).toLowerCase()] : undefined;
  if (!mime) return null;
  if (seen.has(name)) return null; // cycle guard: already on this embedding chain
  let body = content;
  if (mime === 'image/svg+xml') {
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    body = rewriteNestedSvgPresentationUrls(
      rewriteNestedSvgCssUrls(
        rewriteNestedSvgImageRefs(rewriteSvgUseRefs(content, byPath), byPath, nextSeen),
        byPath,
        nextSeen,
      ),
      byPath,
      nextSeen,
    );
  }
  // encodeURIComponent escapes quotes, # and % as well, so the URI is
  // safe inside a quoted attribute value and inside url(...). A nested
  // data: URI inside the SVG is percent-encoded a second time here,
  // which is exactly right: decoding the outer URI once yields the
  // inner data: URI intact.
  //
  // encodeURIComponent does NOT escape ( and ) — so a literal `url(`
  // (or a lone `)`) inside the embedded file's own text, comments or
  // already-rewritten CSS would survive inside the data: URI, and the
  // document-level rewriteCssUrls pass (which runs after embedding)
  // would match it as a live CSS reference and rewrite it, corrupting
  // the file's prose — and a literal `)` could cut a real url(...) match
  // short. Encoding both parens here closes that whole class: after
  // this, no literal parenthesis can occur inside any emitted data:
  // URI, and decoding still recovers the original bytes exactly.
  return `data:${mime},${encodeURIComponent(body).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
}

/**
 * data: URI for a local reference that points at an embeddable project
 * image, or null when the reference is external, has subfolders, points
 * at a missing file, or is not an image we can embed. Shares the exact
 * resolution rules of resolveLocalFile (see normalizeLocalRef). `seen`
 * is passed through to imageDataUri so nested SVG embedding stays
 * cycle-safe (see there).
 */
function resolveImageDataUri(
  ref: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string> = new Set(),
): string | null {
  const name = normalizeLocalRef(ref);
  if (name === null) return null;
  const content = byPath.get(name);
  if (content === undefined) return null;
  return imageDataUri(name, content, byPath, seen);
}

/**
 * Rewrite the href / xlink:href attributes of a single <image> tag to
 * data: URIs, one attribute at a time with its own value. Shared by the
 * inline-<svg> pass in rewriteAssetRefs and by the nested-SVG pass
 * below, so both apply the same rules (external, missing, subfolder and
 * non-image references stay untouched; quote style is preserved).
 */
function rewriteImageTagHrefs(
  tag: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string>,
): string {
  return tag.replace(
    /\b((?:xlink:)?href)\s*=\s*(["'])([^"']*)\2/gi,
    (m, attr: string, quote: string, ref: string) => {
      const uri = resolveImageDataUri(ref, byPath, seen);
      if (uri === null) return m;
      return `${attr}=${quote}${uri}${quote}`;
    },
  );
}

/**
 * Rewrite <image href> references inside an SVG file's own content
 * before it is embedded as a data: URI. Only <image> is matched —
 * <use href="…#symbol"> gets its own pass (rewriteSvgUseRefs, which
 * runs before this one): it cannot be rewritten to a data: URI at
 * all, so its target element is inlined instead.
 */
function rewriteNestedSvgImageRefs(
  svg: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string>,
): string {
  return svg.replace(/<image\b[^>]*>/gi, (tag) => rewriteImageTagHrefs(tag, byPath, seen));
}

/**
 * Rewrite url(...) references inside an SVG file's own CSS before it is
 * embedded as a data: URI — the <style> blocks it carries and the
 * style="…" attributes on its elements. Only those two CSS contexts
 * are touched, on purpose:
 *
 * - A <style> block or a style attribute is CSS, where url(otro.svg)
 *   is a live reference (fill/clip-path/filter/mask pointing at a
 *   paint server in another project file). Left verbatim it resolves
 *   against the data: base once embedded and breaks — the hole the
 *   01-12 log named, one level inside the file.
 * - Text content is NOT scanned: an SVG <text> element (or a comment)
 *   containing the literal characters `url(logo.svg)` is prose, not a
 *   reference, and rewriting it would corrupt what the user sees.
 *   The <style> pass matches whole <style>…</style> spans and the
 *   attribute pass only runs inside tag spans (<[^>]*>), so neither
 *   can reach text content.
 *
 * url(#fragment) stays intact: normalizeLocalRef strips the fragment
 * to an empty name and resolveImageDataUri returns null — the fragment
 * selects an element inside the same file, which needs no embedding.
 * url(otro.svg#fragment) is rewritten to the whole file's data: URI
 * with the fragment dropped, the same as the document-level
 * rewriteCssUrls already does for CSS in index.html: a paint-server
 * reference that selects one element inside another file cannot
 * survive embedding as a whole file, and treating it like a plain
 * file reference is the consistent (if imperfect) behaviour.
 * fill="url(…)" presentation attributes are NOT touched here: they
 * are a different context from CSS url() and get their own pass
 * (see rewriteNestedSvgPresentationUrls below).
 */
function rewriteNestedSvgCssUrls(
  svg: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string>,
): string {
  // <style> blocks: rewrite the CSS between the tags, keep the tags.
  svg = svg.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, css: string, close: string) =>
      open + rewriteCssUrls(css, byPath, seen) + close,
  );
  // style="…" attributes: only inside tag spans, never in text content.
  svg = svg.replace(/<[^>]*>/g, (tag) =>
    tag.replace(
      /\bstyle\s*=\s*("[^"]*"|'[^']*')/gi,
      (m, quoted: string) => {
        const quote = quoted[0];
        const inner = quoted.slice(1, -1);
        const rewritten = rewriteCssUrls(inner, byPath, seen);
        return rewritten === inner ? m : `style=${quote}${rewritten}${quote}`;
      },
    ),
  );
  return svg;
}

/**
 * Rewrite url(...) references in an SVG file's own presentation
 * attributes before it is embedded as a data: URI — fill, stroke,
 * clip-path, filter, mask and the marker* attributes, whose values can
 * be a paint server in another project file
 * (`<rect fill="url(paint.svg)">`). Left verbatim it resolves against
 * the data: base once embedded and the shape renders unfilled — the
 * hole the 02-12 log named, one level inside the file.
 *
 * Only tag spans are scanned (<[^>]*>), so text content is never
 * touched: a <text> element whose prose mentions `fill="url(…)"` stays
 * verbatim, for the same reason the <style>/style="…" pass does not
 * scan text. The same caveat as that pass applies: an attribute value
 * quoted inside another attribute's quoted value could in theory be
 * matched (an exotic, hand-written case); project SVGs generated by
 * tools do not carry such values.
 *
 * Only the whitelisted attributes are matched — a data-* or title
 * attribute that happens to contain `url(logo.svg)` as prose is not
 * a reference and is left alone. Each attribute's value is rewritten
 * with the same rewriteCssUrls used for real CSS, so url(#fragment)
 * stays intact (same-file paint server), url(otro.svg#fragment) is
 * rewritten to the whole file with the fragment dropped (same
 * consistent behaviour as the CSS passes), a fallback colour after
 * the url (`fill="url(paint.svg) red"`, valid SVG2/CSS) is kept, and
 * external, missing, subfolder and non-image references stay
 * untouched. Plain colours (`fill="#ff0000"`, `fill="none"`) contain
 * no url( and pass through unchanged.
 *
 * This pass is deliberately separate from rewriteNestedSvgCssUrls:
 * a presentation attribute is not CSS — its value is a single paint
 * reference, not a declaration block — and keeping the contexts apart
 * is what lets each pass state its own scope honestly. Note the
 * document-level rewriteCssUrls already rewrites fill="url(…)" on
 * INLINE <svg> in index.html (its match is context-free); this pass
 * exists only for the file-embedded case, where the document-level
 * pass can never reach inside the encoded data: URI.
 */
function rewriteNestedSvgPresentationUrls(
  svg: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string>,
): string {
  return svg.replace(/<[^>]*>/g, (tag) =>
    tag.replace(
      /\b(marker-start|marker-mid|marker-end|marker|clip-path|filter|mask|fill|stroke)\s*=\s*("[^"]*"|'[^']*')/gi,
      (m, attr: string, quoted: string) => {
        const quote = quoted[0];
        const inner = quoted.slice(1, -1);
        const rewritten = rewriteCssUrls(inner, byPath, seen);
        return rewritten === inner ? m : `${attr}=${quote}${rewritten}${quote}`;
      },
    ),
  );
}

/**
 * Escape a string for interpolation into a RegExp.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Every id="…" value in a document (quoted ids only), used to keep
 * generated ids from colliding with ids the project already has.
 */
function collectIds(content: string): Set<string> {
  const ids = new Set<string>();
  const re = /\bid\s*=\s*(["'])([^"']*)\1/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) ids.add(m[2]);
  return ids;
}

/**
 * The element carrying id="…" inside an SVG document, as its exact
 * markup — opening tag through its matching close tag, or the
 * self-closing tag. Nested elements of the same name are counted
 * (a <g> can hold a <g>), comments are skipped, and an id that only
 * occurs in text content (no '<' before it without an intervening
 * '>') is not mistaken for an element's id. Only quoted ids are
 * found; an unquoted id=… is left for the caller to leave alone.
 * Returns null when no such element exists or its close tag is
 * missing (malformed markup).
 */
function findElementById(
  content: string,
  id: string,
): { markup: string; tagName: string } | null {
  const idRe = new RegExp(`\\bid\\s*=\\s*(["'])${escapeRegExp(id)}\\1`, 'g');
  let idMatch: RegExpExecArray | null;
  while ((idMatch = idRe.exec(content)) !== null) {
    const lt = content.lastIndexOf('<', idMatch.index);
    if (lt < 0) continue;
    if (content.slice(lt, idMatch.index).includes('>')) continue;
    const tagMatch = /^<([A-Za-z][\w:.-]*)(\s[^>]*)?>/.exec(content.slice(lt));
    if (!tagMatch) continue;
    const tagName = tagMatch[1];
    const openEnd = lt + tagMatch[0].length;
    if (tagMatch[0].endsWith('/>')) {
      return { markup: content.slice(lt, openEnd), tagName };
    }
    const scan = /<!--[\s\S]*?-->|<\/?([A-Za-z][\w:.-]*)\b[^>]*>/g;
    scan.lastIndex = openEnd;
    let depth = 1;
    let m: RegExpExecArray | null;
    while ((m = scan.exec(content)) !== null) {
      if (m[0].startsWith('<!--')) continue;
      if (m[1] !== tagName) continue;
      if (m[0].startsWith('</')) {
        depth--;
        if (depth === 0) return { markup: content.slice(lt, scan.lastIndex), tagName };
      } else if (!m[0].endsWith('/>')) {
        depth++;
      }
    }
    // No matching close tag: malformed element, keep looking.
  }
  return null;
}

function sanitizeIdPart(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
}

/** A base id not already in `used`, with a -2, -3, … suffix if needed. */
function uniqueForgeId(base: string, used: Set<string>): string {
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) candidate = `${base}-${n++}`;
  return candidate;
}

/**
 * State shared while inlining <use> targets into one document (the
 * preview document, or one embedded SVG file's content): the generated
 * ids must be unique across that whole document, and a target inlined
 * once is reused by every later <use> pointing at it instead of being
 * copied again — a second copy would be a duplicate id, and the later
 * <use> would resolve to the first copy anyway.
 */
interface UseInlineState {
  byPath: Map<string, string>;
  usedIds: Set<string>;
  /** key "file#id" -> new id, for targets already inlined (dedupe). */
  inlined: Map<string, string>;
  /** key -> new id, for targets being inlined right now (cycles). */
  pending: Map<string, string>;
  /** file -> new id, for whole-file roots already inlined (dedupe). */
  inlinedRoot: Map<string, string>;
  /** file -> new id, for whole-file roots being inlined right now (cycles). */
  pendingRoot: Map<string, string>;
  /** Inlined element markups, in first-use order. */
  defs: string[];
}

/**
 * Resolve one <use> target to the id it was inlined under: a fragment
 * target goes through inlineUseTarget, a whole-file target (no
 * fragment) through inlineRootTarget. null leaves the <use> alone.
 */
function resolveUseTarget(
  file: string,
  fragment: string | null,
  state: UseInlineState,
): string | null {
  return fragment === null
    ? inlineRootTarget(file, state)
    : inlineUseTarget(file, fragment, state);
}

/**
 * Rewrite the href / xlink:href of a single <use> tag when it points
 * at a project .svg file, with or without a fragment
 * (`icons.svg#home` or `icons.svg`). `resolve` maps (file, fragment)
 * to the replacement id (without '#') or null to leave the reference
 * alone; fragment is null for a whole-file reference. Same-document
 * references (`#home`), references with an empty fragment
 * (`icons.svg#`), external, missing, subfolder and non-.svg
 * references are all left intact by the checks here. Both href and
 * xlink:href are rewritten independently when a tag carries both
 * (see rewriteImageTagHrefs for the same pattern).
 */
function rewriteUseTagHref(
  tag: string,
  byPath: Map<string, string>,
  resolve: (file: string, fragment: string | null) => string | null,
): string {
  return tag.replace(
    /\b((?:xlink:)?href)\s*=\s*(["'])([^"']*)\2/gi,
    (m, attr: string, quote: string, ref: string) => {
      const hash = ref.indexOf('#');
      if (hash === 0) return m; // same-document reference (#local)
      const filePart = hash < 0 ? ref : ref.slice(0, hash);
      const fragment = hash < 0 ? null : ref.slice(hash + 1);
      if (fragment !== null && !fragment) return m; // trailing '#' with no id
      const name = normalizeLocalRef(filePart);
      if (name === null || !name.toLowerCase().endsWith('.svg')) return m;
      if (!byPath.has(name)) return m;
      const replacement = resolve(name, fragment);
      if (replacement === null) return m;
      return `${attr}=${quote}#${replacement}${quote}`;
    },
  );
}

/**
 * Inline the element with id `targetId` from project file `file` into
 * the document being built, and return the id it was inlined under —
 * or null when it cannot be inlined (file missing, not an .svg, id
 * not found), in which case the caller leaves the <use> alone.
 *
 * Why inline instead of rewriting to a data: URI: a <use> cannot
 * point at a data: URI at all — Chrome paints 0 pixels for a data:
 * reference (and RFC 2397 forbids fragments on data: URIs, so
 * `data:…#symbol` could not select the element even if the fetch
 * worked). The same-document fragment reference is the pattern
 * browsers do support (the icon-sprite pattern), so the element is
 * copied into a <defs> of the referencing document and the <use>
 * points at it with a plain `#id`.
 *
 * The copy is renamed (`__forge_<file>_<id>`, suffixed on collision)
 * so it can never clash with an id the project already has, and every
 * reference inside the copy is remapped to the copy it names:
 * - url(#id) and href="#id" that select an element of the SAME source
 *   file (a gradient, clip path or nested <use> the symbol depends on)
 *   are inlined the same way, recursively — the transitive closure,
 *   so the inlined symbol renders whole instead of with a hole where
 *   its paint server should be. A reference to an id the source file
 *   does not define is left intact: it was written against the
 *   referencing document (or is missing, as before). Only <style>
 *   blocks and tag spans are scanned, never text content, for the
 *   same reason the CSS passes do not scan text.
 * - <use href="other.svg#id"> inside the copy is inlined the same
 *   way (cross-file chain).
 * References the copy makes to other project files as images or CSS
 * (<image href>, url(otro.svg), fill="url(otro.svg)") are NOT handled
 * here: the passes that run after inlining (rewriteAssetRefs /
 * rewriteCssUrls at document level, the nested passes inside an
 * embedded file) rewrite those over the whole document, defs
 * included — inlining runs first precisely so they see the copy.
 *
 * Cycles terminate: a target being inlined already (a ↔ b, or a
 * symbol that references itself) returns the id it was assigned
 * before its content was processed, so the reference points at the
 * element that is about to exist in <defs>. A cycle cannot render
 * correctly anyway — but it must not hang the preview build.
 */
function inlineUseTarget(
  file: string,
  targetId: string,
  state: UseInlineState,
): string | null {
  const key = `${file}#${targetId}`;
  const done = state.inlined.get(key);
  if (done !== undefined) return done;
  const inProgress = state.pending.get(key);
  if (inProgress !== undefined) return inProgress;
  const content = state.byPath.get(file);
  if (content === undefined) return null;
  const found = findElementById(content, targetId);
  if (found === null) return null;
  const base = `__forge_${sanitizeIdPart(file.replace(/\.svg$/i, ''))}_${sanitizeIdPart(targetId)}`;
  const newId = uniqueForgeId(base, state.usedIds);
  state.usedIds.add(newId);
  state.pending.set(key, newId);
  // The element's own id is the first id="targetId" in its markup
  // (the opening tag precedes any descendant, and url(#…)/href="#…"
  // references spell the id with a '#' instead).
  let markup = found.markup.replace(
    new RegExp(`\\bid\\s*=\\s*(["'])${escapeRegExp(targetId)}\\1`),
    (_m, q: string) => `id=${q}${newId}${q}`,
  );
  const sourceIds = collectIds(content);
  // Cross-file <use> targets inside the element first: after this
  // step their hrefs are plain #newId, which the remap below leaves
  // alone (a generated id is never an id of the source file). A
  // whole-file target (<use href="other.svg">) inlines the other
  // file's root the same way (see inlineRootTarget).
  markup = markup.replace(/<use\b[^>]*>/gi, (tag) =>
    rewriteUseTagHref(tag, state.byPath, (f, id) => resolveUseTarget(f, id, state)),
  );
  // Same-file fragment references inside the element, in <style>
  // blocks and tag spans only — never in text content.
  const remapFragments = (text: string): string => {
    text = text.replace(
      /url\(\s*(["']?)#([^)"'\s]+)\1\s*\)/g,
      (m, q: string, id: string) => {
        if (!sourceIds.has(id)) return m;
        const renamed = inlineUseTarget(file, id, state);
        return renamed === null ? m : `url(${q}#${renamed}${q})`;
      },
    );
    text = text.replace(
      /\b((?:xlink:)?href)\s*=\s*(["'])#([^"']*)\2/gi,
      (m, attr: string, quote: string, id: string) => {
        if (!sourceIds.has(id)) return m;
        const renamed = inlineUseTarget(file, id, state);
        return renamed === null ? m : `${attr}=${quote}#${renamed}${quote}`;
      },
    );
    return text;
  };
  markup = markup.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, css: string, close: string) =>
      open + remapFragments(css) + close,
  );
  markup = markup.replace(/<[^>]*>/g, (tag) => remapFragments(tag));
  state.pending.delete(key);
  state.inlined.set(key, newId);
  state.defs.push(markup);
  return newId;
}

/**
 * The root <svg> element of an SVG file, as its exact markup, with
 * the id it already carries (or null when it has none). The XML
 * prolog, DOCTYPE and leading comments are skipped: they describe
 * the file, not the element a <use> clones. A self-closing root
 * (<svg …/>) returns just its tag. Returns null when the file has
 * no <svg> root or its close tag is missing (malformed markup).
 *
 * The id is matched with (^|\s) before it, not \b: a data-id="…"
 * attribute must not be mistaken for the element's id (in
 * `data-id`, the `-` before `id` is a word boundary, so \bid
 * would match it).
 */
function findRootSvg(content: string): { markup: string; oldId: string | null } | null {
  let rest = content;
  for (;;) {
    const trimmed = rest.replace(/^\s+/, '');
    if (trimmed.startsWith('<?')) {
      const end = trimmed.indexOf('?>');
      if (end < 0) return null;
      rest = trimmed.slice(end + 2);
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(trimmed)) {
      const end = trimmed.indexOf('>');
      if (end < 0) return null;
      rest = trimmed.slice(end + 1);
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      const end = trimmed.indexOf('-->');
      if (end < 0) return null;
      rest = trimmed.slice(end + 3);
      continue;
    }
    rest = trimmed;
    break;
  }
  const openMatch = /^<svg\b[^>]*>/i.exec(rest);
  if (!openMatch) return null;
  const openTag = openMatch[0];
  const idMatch = /(?:^|\s)id\s*=\s*(["'])([^"']*)\1/i.exec(openTag);
  const oldId = idMatch ? idMatch[2] : null;
  if (openTag.endsWith('/>')) {
    return { markup: openTag, oldId };
  }
  const scan = /<!--[\s\S]*?-->|<\/?svg\b[^>]*>/gi;
  scan.lastIndex = openTag.length;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = scan.exec(rest)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) return { markup: rest.slice(0, scan.lastIndex), oldId };
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  return null;
}

/**
 * Inline the ROOT element of project file `file` into the document
 * being built, and return the id it was inlined under — or null when
 * it cannot be inlined (file missing, not an .svg, no <svg> root),
 * in which case the caller leaves the <use> alone.
 *
 * This is the whole-file twin of inlineUseTarget: a
 * `<use href="icons.svg">` with no fragment clones the referenced
 * file's root element (SVG 2, §use), so the preview must show that
 * root, not an empty <use> — left verbatim it resolves against the
 * srcDoc base and renders nothing, the same lie the fragment fix
 * removed for <use href="…#symbol">, only for the reuse element
 * itself. The same "inline instead of data: URI" reasoning applies:
 * a <use> cannot point at a data: URI at all, and a whole file
 * embedded as a data: URI could not be cloned by reference anyway.
 *
 * The root element keeps its own attributes (viewBox, width,
 * height) — they are what the clone renders with — and gets a
 * generated id (added when it has none, replaced when it has one),
 * so the <use> can point at it with a plain #id. Its inner
 * references are remapped exactly like inlineUseTarget's: cross-file
 * <use> targets (with or without a fragment) are inlined the same
 * way, and url(#id)/href="#id" selecting an element of the same file
 * are inlined too — with one extra case: a reference to the root's
 * own old id is remapped straight to the new id instead of inlining
 * the root a second time. References the copy makes to other project
 * files as images or CSS are left for the passes that run after
 * inlining, as with inlineUseTarget.
 *
 * Cycles terminate the same way: a root being inlined already (a
 * file that <use>s its own root, or a ↔ b roots) returns the id it
 * was assigned before its content was processed.
 */
function inlineRootTarget(file: string, state: UseInlineState): string | null {
  const done = state.inlinedRoot.get(file);
  if (done !== undefined) return done;
  const inProgress = state.pendingRoot.get(file);
  if (inProgress !== undefined) return inProgress;
  const content = state.byPath.get(file);
  if (content === undefined) return null;
  const found = findRootSvg(content);
  if (found === null) return null;
  const base = `__forge_${sanitizeIdPart(file.replace(/\.svg$/i, ''))}__root`;
  const newId = uniqueForgeId(base, state.usedIds);
  state.usedIds.add(newId);
  state.pendingRoot.set(file, newId);
  // Give the root element its new id: replace the id it already has,
  // or add one right after the tag name when it has none. The id is
  // in the opening tag, which precedes any descendant — and the
  // match requires (^|\s) before `id` so a data-id="…" on the root
  // is not mistaken for its id (see findRootSvg).
  const openTagMatch = /^<svg\b[^>]*>/i.exec(found.markup);
  const openTag = openTagMatch![0];
  let newOpenTag: string;
  if (/(?:^|\s)id\s*=\s*(["'])[^"']*\1/i.test(openTag)) {
    newOpenTag = openTag.replace(
      /(^|\s)id\s*=\s*(["'])[^"']*\2/i,
      (_m, pre: string, q: string) => `${pre}id=${q}${newId}${q}`,
    );
  } else {
    newOpenTag = openTag.replace(/^<svg\b/i, `<svg id="${newId}"`);
  }
  let markup = newOpenTag + found.markup.slice(openTag.length);
  const sourceIds = collectIds(content);
  const oldRootId = found.oldId;
  // Cross-file <use> targets inside the element first (see
  // inlineUseTarget for why): whole-file targets inline the other
  // file's root, fragment targets inline the symbol.
  markup = markup.replace(/<use\b[^>]*>/gi, (tag) =>
    rewriteUseTagHref(tag, state.byPath, (f, id) => resolveUseTarget(f, id, state)),
  );
  // Same-file fragment references inside the element, in <style>
  // blocks and tag spans only — never in text content.
  const remapFragments = (text: string): string => {
    text = text.replace(
      /url\(\s*(["']?)#([^)"'\s]+)\1\s*\)/g,
      (m, q: string, id: string) => {
        if (oldRootId !== null && id === oldRootId) return `url(${q}#${newId}${q})`;
        if (!sourceIds.has(id)) return m;
        const renamed = inlineUseTarget(file, id, state);
        return renamed === null ? m : `url(${q}#${renamed}${q})`;
      },
    );
    text = text.replace(
      /\b((?:xlink:)?href)\s*=\s*(["'])#([^"']*)\2/gi,
      (m, attr: string, quote: string, id: string) => {
        if (oldRootId !== null && id === oldRootId) return `${attr}=${quote}#${newId}${quote}`;
        if (!sourceIds.has(id)) return m;
        const renamed = inlineUseTarget(file, id, state);
        return renamed === null ? m : `${attr}=${quote}#${renamed}${quote}`;
      },
    );
    return text;
  };
  markup = markup.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, css: string, close: string) =>
      open + remapFragments(css) + close,
  );
  markup = markup.replace(/<[^>]*>/g, (tag) => remapFragments(tag));
  state.pendingRoot.delete(file);
  state.inlinedRoot.set(file, newId);
  state.defs.push(markup);
  return newId;
}

/**
 * Rewrite <use href="file.svg#id"> references inside inline <svg>
 * blocks to same-document fragment references, inlining the target
 * element (see inlineUseTarget) into a <defs> right after the
 * block's opening tag; a <use href="file.svg"> with no fragment
 * inlines the file's whole root element instead (see
 * inlineRootTarget). Runs before rewriteAssetRefs, so the inlined
 * copy's own <image>/CSS/presentation references are rewritten by
 * the passes that follow, over the whole document — and it is also
 * the first pass inside imageDataUri, so a <use> inside an embedded
 * SVG file gets the same treatment one level deeper.
 *
 * Only <svg>…</svg> blocks are scanned (balanced, comments skipped):
 * a <use> outside any <svg> is invalid markup browsers ignore, and
 * there is no <svg> to hold its <defs>. A malformed block with no
 * matching close tag is left alone. A <use href="file.svg"> with no
 * fragment inlines the file's whole root element instead (see
 * inlineRootTarget). Every reference rewriteUseTagHref declines
 * stays verbatim.
 */
function rewriteSvgUseRefs(html: string, byPath: Map<string, string>): string {
  const state: UseInlineState = {
    byPath,
    usedIds: collectIds(html),
    inlined: new Map(),
    pending: new Map(),
    inlinedRoot: new Map(),
    pendingRoot: new Map(),
    defs: [],
  };
  interface SvgSpan { openStart: number; openEnd: number; closeStart: number; closeEnd: number }
  const spans: SvgSpan[] = [];
  const scan = /<!--[\s\S]*?-->|<\/?svg\b[^>]*>/gi;
  let depth = 0;
  let openStart = -1;
  let openEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = scan.exec(html)) !== null) {
    const token = m[0];
    if (token.startsWith('<!--')) continue;
    if (token.startsWith('</')) {
      if (depth === 1 && openStart >= 0) {
        spans.push({ openStart, openEnd, closeStart: m.index, closeEnd: scan.lastIndex });
        openStart = -1;
      }
      if (depth > 0) depth--;
    } else if (token.endsWith('/>')) {
      // Self-closing <svg/>: no content, no <use> inside.
      continue;
    } else {
      if (depth === 0) { openStart = m.index; openEnd = scan.lastIndex; }
      depth++;
    }
  }
  if (spans.length === 0) return html;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    const before = state.defs.length;
    const inner = html.slice(span.openEnd, span.closeStart);
    const rewritten = inner.replace(/<use\b[^>]*>/gi, (tag) =>
      rewriteUseTagHref(tag, byPath, (f, id) => resolveUseTarget(f, id, state)),
    );
    const fresh = state.defs.slice(before);
    out += html.slice(cursor, span.openEnd);
    if (fresh.length > 0) out += `<defs>${fresh.join('')}</defs>`;
    out += rewritten;
    cursor = span.closeStart;
  }
  out += html.slice(cursor);
  return out;
}

/**
 * Rewrite local image references in src/href attributes to data: URIs,
 * so they load in the preview. A srcDoc iframe cannot resolve relative
 * URLs (its base is about:srcdoc), so `<img src="logo.svg">` rendered a
 * broken image in the preview while the exported ZIP — files side by
 * side — worked fine: the preview lied about the project, in the same
 * way the 23-11 substitution did. Only the reference value is replaced;
 * every other attribute on the tag is kept verbatim.
 *
 * Covered: src on img/source/video/audio/track/input, poster on video,
 * srcset on img/source (see rewriteSrcsetValue), imagesrcset on
 * <link rel="preload" as="image"> (same srcset rewriting), href and
 * xlink:href on <image> (the SVG element — an inline <svg> can embed a
 * project image the same way an <img> does), and href on
 * <link> that is not a stylesheet (e.g. rel="icon" — stylesheet links
 * were already inlined above). Anchors (<a href>) are deliberately
 * untouched: rewriting one to a data: URI would navigate the preview
 * away to a bare document instead of the linked project page. <object>
 * and <embed> are untouched too: the preview CSP sets object-src 'none',
 * so they could never load in the preview anyway.
 */
function rewriteAssetRefs(html: string, byPath: Map<string, string>): string {
  html = html.replace(
    /<(img|source|video|audio|track|input)\b[^>]*\bsrc=(["'])([^"']*)\2[^>]*>/gi,
    (tag, _name: string, quote: string, src: string) => {
      const uri = resolveImageDataUri(src, byPath);
      if (uri === null) return tag;
      return tag.replace(
        /(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*')/i,
        `$1${quote}${uri}${quote}`,
      );
    },
  );
  html = html.replace(
    /<video\b[^>]*\bposter=(["'])([^"']*)\1[^>]*>/gi,
    (tag, quote: string, poster: string) => {
      // The poster is the still image shown before playback starts; it
      // is an image reference like src, so it gets the same data: URI
      // treatment. A <video src="clip.mp4"> keeps its (unresolvable)
      // relative src — raster/video files cannot exist in a project
      // (validateOps only allows .svg images) — but its poster, when it
      // points at a project .svg, can and must render: without this the
      // preview showed a black frame where the exported ZIP shows the
      // poster, the same lie as src/srcset/imagesrcset before their
      // fixes. Only <video> carries poster, so only it is matched.
      const uri = resolveImageDataUri(poster, byPath);
      if (uri === null) return tag;
      return tag.replace(
        /(\bposter\s*=\s*)(?:"[^"]*"|'[^']*')/i,
        `$1${quote}${uri}${quote}`,
      );
    },
  );
  html = html.replace(
    /<image\b[^>]*>/gi,
    (tag) => {
      // <image> only exists inside inline <svg>: it embeds a raster or
      // vector image the same way <img> does, so its href (and the
      // legacy xlink:href some generators still emit) gets the same
      // data: URI treatment. Each attribute is rewritten independently
      // with its own value, so a tag carrying both href and xlink:href
      // pointing at different files keeps each file's own URI — a
      // single outer match with a greedy [^>]* would have paired the
      // last attribute's value with the first attribute's slot.
      // <use href="…"> is NOT rewritten here: its fragment selects
      // one element inside the referenced file, and a data: URI
      // cannot carry that fragment at all (Chrome paints 0 pixels
      // for a data: <use> target, and RFC 2397 forbids fragments on
      // data: URIs) — so rewriteSvgUseRefs, which runs before this
      // pass, inlines the target element into a <defs> instead and
      // points the <use> at it with a same-document fragment.
      return rewriteImageTagHrefs(tag, byPath, new Set());
    },
  );
  html = html.replace(
    /<(img|source)\b[^>]*\bsrcset=(["'])([^"']*)\2[^>]*>/gi,
    (tag, _name: string, quote: string, srcset: string) => {
      const rewritten = rewriteSrcsetValue(srcset, byPath);
      if (rewritten === srcset) return tag;
      return tag.replace(
        /(\bsrcset\s*=\s*)(?:"[^"]*"|'[^']*')/i,
        `$1${quote}${rewritten}${quote}`,
      );
    },
  );
  html = html.replace(
    /<link\b[^>]*href=(["'])([^"']*)\1[^>]*>/gi,
    (tag, quote: string, href: string) => {
      if (/rel=["']?stylesheet/i.test(tag)) return tag;
      const uri = resolveImageDataUri(href, byPath);
      if (uri === null) return tag;
      return tag.replace(
        /(\bhref\s*=\s*)(?:"[^"]*"|'[^']*')/i,
        `$1${quote}${uri}${quote}`,
      );
    },
  );
  html = html.replace(
    /<link\b[^>]*\bimagesrcset=(["'])([^"']*)\1[^>]*>/gi,
    (tag, quote: string, srcset: string) => {
      // imagesrcset only takes effect on <link rel="preload"
      // as="image"> (it picks the responsive candidate to preload);
      // on any other link the attribute is inert, so only rewrite
      // there — rewriting it elsewhere would be harmless but would
      // change output for no effect. The href of the same tag was
      // already rewritten above (preload links are not stylesheets).
      if (!/rel=["']?preload/i.test(tag)) return tag;
      const as = attrValue(tag, 'as');
      if (as === null || as.toLowerCase() !== 'image') return tag;
      const rewritten = rewriteSrcsetValue(srcset, byPath);
      if (rewritten === srcset) return tag;
      return tag.replace(
        /(\bimagesrcset\s*=\s*)(?:"[^"]*"|'[^']*')/i,
        `$1${quote}${rewritten}${quote}`,
      );
    },
  );
  return html;
}

/**
 * Rewrite local image references inside a srcset attribute value to
 * data: URIs, keeping descriptors and separators verbatim.
 *
 * Why this is safe despite the comma inside a data: URI: the WHATWG
 * "parse a srcset attribute" algorithm collects each candidate URL as
 * a run of non-whitespace characters (step 6), so the comma in
 * `data:image/svg+xml,…` is part of the URL token, not a candidate
 * separator — the separator is the comma followed by whitespace
 * between candidates. (The 2013 WebKit bug where the comma split a
 * base64 URL predates the 2016 alignment of all three engines to this
 * algorithm.) The scanner below mirrors that algorithm: it consumes
 * whitespace/commas as separators, takes the next non-whitespace run
 * as the URL, strips at most the trailing separator commas, and copies
 * the descriptor text after it verbatim — so a data: URI the author
 * already wrote in srcset also survives intact (its comma is inside
 * the non-whitespace run, never a split point).
 *
 * Only the URL part of a candidate is replaced; descriptors (`1x`,
 * `2x`, `400w`), the `sizes` attribute and every other attribute are
 * untouched. External, missing, subfolder and non-image candidates
 * stay as they are, by the same resolution rules as resolveLocalFile.
 * A candidate with no descriptor (`logo.svg, …`) keeps its trailing
 * comma separator. A malformed run such as `logo.svg,logo2.svg 2x`
 * (comma with no space) is one URL token per the spec, resolves to no
 * project file, and is left untouched.
 */
function rewriteSrcsetValue(value: string, byPath: Map<string, string>): string {
  let out = '';
  let i = 0;
  const n = value.length;
  while (i < n) {
    // Splitting loop: consume separators (whitespace and commas).
    let j = i;
    while (j < n && (/\s/.test(value[j]) || value[j] === ',')) j++;
    out += value.slice(i, j);
    i = j;
    if (i >= n) break;
    // URL: a run of non-whitespace characters (may contain commas,
    // e.g. the one inside an already-present data: URI).
    let k = i;
    while (k < n && !/\s/.test(value[k])) k++;
    let url = value.slice(i, k);
    // A trailing comma here is the candidate separator, not part of
    // the URL (spec step 8 strips at most the trailing commas) — and
    // when it is present there is NO descriptor to copy: the text
    // after it belongs to the next candidate, not to this one
    // (`logo.svg, logo2.svg 2x` is two candidates, not a URL with a
    // `logo2.svg 2x` descriptor).
    const hadTrailingComma = url.endsWith(',');
    let trailingCommas = '';
    while (url.endsWith(',')) {
      url = url.slice(0, -1);
      trailingCommas += ',';
    }
    const uri = resolveImageDataUri(url, byPath);
    out += uri ?? url;
    out += trailingCommas;
    i = k;
    if (!hadTrailingComma) {
      // Descriptors: copy verbatim until the next comma or the end.
      let m = i;
      while (m < n && value[m] !== ',') m++;
      out += value.slice(i, m);
      i = m;
    }
    // With a trailing comma the loop continues at the splitting loop,
    // which consumes the whitespace before the next candidate.
  }
  return out;
}

/**
 * Rewrite local image references inside CSS url(...) to data: URIs.
 * Runs over the whole assembled document, so it covers the CSS inlined
 * from project .css files, <style> blocks inside index.html, and inline
 * style="…" attributes alike — all of them resolve relative URLs against
 * the same unusable srcDoc base. url() inside a JS string is rewritten
 * the same way, which is also the correct runtime value there (a script
 * building `background: url(logo.svg)` gets the working data: URI).
 * External, missing and non-image references are left untouched.
 */
function rewriteCssUrls(
  html: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string> = new Set(),
): string {
  return html.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi,
    (match, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
      const ref = (dq ?? sq ?? uq ?? '').trim();
      const uri = resolveImageDataUri(ref, byPath, seen);
      if (uri === null) return match;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
      return `url(${quote}${uri}${quote})`;
    },
  );
}

/**
 * Assemble project files into a single self-contained HTML document for the
 * sandboxed preview iframe.
 *
 * Relative references (<link href="*.css"> and <script src="*.js">) that
 * point at files inside the project are inlined, because a sandboxed
 * iframe (no allow-same-origin) cannot resolve relative URLs.
 *
 * Only files that actually exist in the project are inlined, by exact
 * path (see resolveLocalFile); external references are left untouched.
 *
 * Inlined content is escaped so it cannot terminate its own container:
 * a `</script` sequence inside inlined JS (e.g. a string like
 * `"<script>"` written by the user) would otherwise end the script block
 * early and corrupt or inject markup into the preview document; the same
 * holds for `</style` inside inlined CSS.
 *
 * Local image assets (project .svg files) are embedded as data: URIs
 * instead of being inlined as elements: an `<img src="logo.svg">`, a
 * `<video poster="logo.svg">`, an inline-SVG
 * `<image href="logo.svg">`, a `srcset="logo.svg 1x, logo2.svg 2x"`,
 * a preload `imagesrcset="logo.svg 1x, logo2.svg 2x"` or a CSS
 * `url(logo.svg)` cannot resolve in a srcDoc iframe, so without this
 * the preview showed a broken image for a project the exported ZIP
 * renders fine. See rewriteAssetRefs / rewriteSrcsetValue /
 * rewriteCssUrls. An .svg that itself embeds another project image
 * via `<image href>` gets that inner reference rewritten too before
 * embedding (recursively, with cycle protection — see imageDataUri),
 * and so do the url(...) references inside its own <style> blocks and
 * style="…" attributes (see rewriteNestedSvgCssUrls) and the url(...)
 * values of its fill/stroke/clip-path/filter/mask/marker presentation
 * attributes (see rewriteNestedSvgPresentationUrls), so the embedded
 * file renders whole instead of with a hole where its own image or
 * paint server should be. A <use href="otro.svg#símbolo"> inside an
 * inline <svg> (or inside an embedded file) is inlined into a <defs>
 * instead — it cannot be rewritten to a data: URI at all (see
 * rewriteSvgUseRefs) — so the preview shows the symbol the exported
 * ZIP shows, rather than an empty <use>; a <use href="otro.svg">
 * with no fragment inlines the file's whole root element the same
 * way.
 *
 * Los atributos que cambian el comportamiento de la etiqueta se
 * conservan al inlinear: un `<script type="module" src="app.js">` se
 * convierte en `<script type="module">` (sin el type, el código con
 * `import`/`export` rompería en la vista previa con un SyntaxError que
 * no existe en el ZIP exportado) y un `<link media="print">` en
 * `<style media="print">` (sin el media, el CSS de impresión se
 * aplicaría a pantalla en la vista previa). `defer` y `async` no se
 * conservan: la especificación los ignora en scripts sin `src`.
 * `nomodule` y `disabled` también se conservan, por el mismo criterio.
 */
export function buildPreviewHtml(files: ProjectFile[]): string {
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  let html = byPath.get('index.html') ?? '';

  const fallback = '<!DOCTYPE html><html><body style="background:#101114;color:#a7abb6;font-family:sans-serif;padding:40px"><p>No index.html in this project yet — generate or create one to see a preview.</p></body></html>';
  if (!html.trim()) {
    return fallback;
  }

  // Inline <link rel="stylesheet" href="..."> for project CSS files.
  html = html.replace(
    /<link\b[^>]*href=["']([^"']+)["'][^>]*>/gi,
    (tag, href: string) => {
      const css = resolveLocalFile(href, byPath);
      if (css === undefined || !/rel=["']?stylesheet/i.test(tag)) return tag;
      const media = attrValue(tag, 'media');
      const attrs =
        (media !== null ? ` media="${escapeAttr(media)}"` : '') +
        (hasBoolAttr(tag, 'disabled') ? ' disabled' : '');
      return `<style${attrs}>\n/* inlined from ${escapeComment(normalizeLocalRef(href) ?? href)} */\n${escapeInlineCss(css)}\n</style>`;
    },
  );

  // Inline <script src="..."></script> for project JS files.
  html = html.replace(
    /<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi,
    (_tag, src: string) => {
      const js = resolveLocalFile(src, byPath);
      if (js === undefined) return _tag;
      const type = attrValue(_tag, 'type');
      const attrs =
        (type !== null ? ` type="${escapeAttr(type)}"` : '') +
        (hasBoolAttr(_tag, 'nomodule') ? ' nomodule' : '');
      return `<script${attrs}>\n/* inlined from ${escapeComment(normalizeLocalRef(src) ?? src)} */\n${escapeInlineJs(js)}\n</script>`;
    },
  );

  // <use href="icons.svg#home"> references a symbol inside another
  // project file: it cannot resolve in a srcDoc iframe, and it cannot
  // be rewritten to a data: URI either (see rewriteSvgUseRefs) — so
  // the target element is inlined into a <defs> and the <use> points
  // at it with a same-document fragment. Runs before rewriteAssetRefs
  // so the inlined copy's own image/CSS references are rewritten too.
  html = rewriteSvgUseRefs(html, byPath);

  // Local image assets (project .svg files) resolve to data: URIs, so
  // <img src>, <link rel="icon"> and CSS url(...) load in the preview
  // instead of pointing at relative URLs a srcDoc iframe cannot resolve
  // (see rewriteAssetRefs / rewriteCssUrls). Runs after inlining, so the
  // CSS that was just inlined gets its url(...) rewritten too.
  html = rewriteCssUrls(rewriteAssetRefs(html, byPath), byPath);

  // Runtime error diagnostics: the sandboxed iframe cannot be read from the
  // outside (opaque origin), so the preview document itself reports JS errors
  // back to the app via postMessage (see injectErrorReporter). The "No
  // index.html" fallback document above gets neither CSP nor a reporter —
  // there is no project code in it to diagnose.
  return injectErrorReporter(injectPreviewCsp(html));
}

function escapeComment(s: string): string {
  return s.replace(/\*\//g, '* /');
}

/** Escapa un valor para reemitirlo entre comillas dobles en un atributo. */
function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/**
 * Valor de un atributo dentro de una etiqueta HTML, con o sin comillas
 * (`type="module"`, `type='module'` o `type=module`); null si no está.
 */
function attrValue(tag: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\\`]+))`, 'i').exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
}

/**
 * Si un atributo booleano (sin valor) está presente en la etiqueta.
 * Los valores entrecomillados se borran antes de buscar, para no
 * confundir un `disabled` dentro de un href con el atributo en sí
 * (p. ej. href="disabled.css" no es un <link disabled>).
 */
function hasBoolAttr(tag: string, name: string): boolean {
  const stripped = tag.replace(/"[^"]*"|'[^']*'/g, '');
  return new RegExp(`\\b${name}\\b`, 'i').test(stripped);
}

/**
 * Neutralize a `</script` sequence inside inlined JS so the inlined code
 * cannot terminate the surrounding <script> block. Replacing `</` with
 * `<\/` is the standard escape: inside a string literal it evaluates back
 * to the original `</script…` text at runtime (`\/` is a valid escape for
 * `/`), inside a comment it is harmless text, and outside strings/comments
 * valid JS never contains `</script` in the first place. The match's
 * original casing is preserved so the runtime string value is unchanged.
 */
function escapeInlineJs(js: string): string {
  return js.replace(/<\/script/gi, (m) => `<\\/${m.slice(2)}`);
}

/**
 * Same protection for inlined CSS against `</style`: `<\/` is a valid
 * escape inside CSS strings and harmless inside comments.
 */
function escapeInlineCss(css: string): string {
  return css.replace(/<\/style/gi, (m) => `<\\/${m.slice(2)}`);
}
