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
 * script-src and connect-src ALSO allow data: — the preview itself
 * rewrites project references to data: URLs (module imports since
 * 07-12, JSON imports since 08-12, fetch() since 09-12), and without
 * data: in the directive the browser would refuse the very URL the
 * preview emitted: a module imported from data: is a script fetch
 * (script-src), a fetch(data:…) is a connect fetch (connect-src).
 * data: content here is never foreign: it is the project's own files,
 * percent-encoded by the preview builder, so allowing it adds no new
 * trust — a generated script could already fetch any https: URL and
 * eval its text under 'unsafe-inline' anyway. The 07-12 module-import
 * fix and the 08-12 JSON-import fix only become real in a browser with
 * this line: before it, their data: URLs were CSP-blocked in the
 * preview (their real-browser confirmation was still pending, as their
 * logs said). The same data: in connect-src also covers the 10-12
 * `new Request()` and `XMLHttpRequest.open()` fixes with no policy
 * change: a Request built from a data: URL and an XHR opened against
 * one are connect fetches under the same directive as fetch().
 *
 * This matters most for the "open in new tab" view, which — unlike the
 * sandboxed iframe — runs without the iframe sandbox. If the project already
 * ships its own Content-Security-Policy meta tag, it is left untouched.
 */
export const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' data: https: http:",
  "style-src 'unsafe-inline' https: http:",
  'img-src data: blob: https: http:',
  'font-src data: https: http:',
  'media-src data: blob: https: http:',
  'connect-src data: https: http:',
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
  // Un @import "base.css" dentro del <style> del SVG se resuelve
  // igual que en el documento (see rewriteCssImports): embebido
  // verbatim resolvería contra la base data: y las reglas del archivo
  // importado faltarían — el mismo hueco, un nivel dentro del archivo.
  svg = svg.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, css: string, close: string) =>
      open + rewriteCssUrls(rewriteCssImports(css, byPath, seen), byPath, seen) + close,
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
 * Avanza el cursor saltando espacios en blanco y comentarios CSS
 * (`/* … *\/`). Un comentario sin cerrar se traga el resto del texto.
 */
function skipCssWsComments(css: string, i: number): number {
  for (;;) {
    while (i < css.length && /\s/.test(css[i])) i++;
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) return css.length;
      i = end + 2;
      continue;
    }
    return i;
  }
}

/**
 * Quita un @charset inicial (solo es válido al principio de la hoja);
 * los comentarios y espacios previos se conservan.
 */
function stripLeadingCharset(css: string): string {
  const m = /^(\s*(?:\/\*[\s\S]*?\*\/\s*)*)@charset\b[^;]*;/i.exec(css);
  return m ? m[1] + css.slice(m[0].length) : css;
}

/**
 * Reescribe los @import que apuntan a un .css del proyecto dentro de
 * un texto CSS, inlinando el contenido del archivo importado — o null
 * cuando el @import no se puede inlinar y debe quedarse intacto.
 *
 * El hueco: un styles.css con `@import "base.css";` se inlinda en la
 * vista previa tal cual (vía <link>), y el @import resuelve contra la
 * base about:srcdoc, que no puede resolver nada — las reglas del
 * archivo importado faltan en silencio en la vista previa mientras el
 * ZIP exportado las aplica, la misma mentira que los arreglos del
 * 23-11 al 05-12, solo que en la hoja de estilos en vez de en el
 * marcado. Un @import con url() tampoco se salvaba: rewriteCssUrls
 * solo reescribe url() a imágenes (.svg) y un .css no es una imagen,
 * así que quedaba intacto y roto igualmente.
 *
 * Solo se tocan los @import de la zona de imports — los que aparecen
 * antes que cualquier otra regla (saltando espacios, comentarios,
 * @charset y sentencias @layer): un @import tras una regla lo ignora
 * el navegador, así que inlinarlo ahí aplicaría reglas que el ZIP no
 * aplica, una mentira en sentido contrario. Por la misma regla, un
 * @import dentro de un comentario o de una cadena nunca se alcanza:
 * los comentarios se saltan y las cadenas solo existen dentro de
 * reglas, que cierran la zona. Un @import dentro de un @media tampoco
 * se toca: ahí es inválido y el navegador lo ignora.
 *
 * Formas aceptadas: `@import "base.css";`, `@import 'base.css';`,
 * `@import url(base.css);` (con o sin comillas), con query/fragmento
 * (`base.css?v=2`). Con lista de medios (`@import "base.css" screen
 * and (max-width: 600px);`) el contenido se envuelve en un @media
 * con esa lista, que es la semántica del @import. Quedan intactos:
 * externos (`https:…`, `//cdn…`), inexistentes, subcarpetas, no-css,
 * con `supports(…)` o `layer(…)` (no se pueden representar con un
 * simple inline) y los que cierran un ciclo (a → b → a): `seen` es la
 * cadena de archivos en curso de inlining y un archivo ya en ella se
 * deja intacto en vez de recursar para siempre — el ciclo tampoco
 * puede renderizar bien, pero no debe colgar el build de la vista
 * previa. El contenido importado se procesa recursivamente (sus
 * propios @import se resuelven igual) y se le quita un @charset
 * inicial, que fuera del inicio de la hoja el navegador ignoraría.
 * El contenido se escapa con escapeInlineCss antes de insertarlo, por
 * la misma razón que el CSS inlinado desde <link>: un `</style`
 * dentro del archivo importado no debe cerrar el bloque <style> que
 * lo recibe. Las referencias url(...) del contenido importado las
 * reescribe después el pase rewriteCssUrls del documento (o el pase
 * anidado dentro de un SVG embebido), igual que hace con el CSS
 * inlinado desde <link>.
 */
function rewriteCssImports(
  css: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string> = new Set(),
): string {
  let out = '';
  let i = 0;
  for (;;) {
    const at = skipCssWsComments(css, i);
    // @charset "…"; se conserva tal cual (solo es válido al inicio;
    // un segundo @charset lo ignora el navegador, así que no estorba).
    const charset = /^@charset\b[^;]*;/i.exec(css.slice(at));
    if (charset) {
      out += css.slice(i, at + charset[0].length);
      i = at + charset[0].length;
      continue;
    }
    // @layer a, b; (forma de sentencia) se conserva; la forma de
    // bloque (@layer a { … }) es una regla y cierra la zona de imports.
    const layerStmt = /^@layer\b[^;{]*;/i.exec(css.slice(at));
    if (layerStmt) {
      out += css.slice(i, at + layerStmt[0].length);
      i = at + layerStmt[0].length;
      continue;
    }
    const imp = /^@import\b/i.exec(css.slice(at));
    if (!imp) break;
    let j = skipCssWsComments(css, at + imp[0].length);
    let ref: string | null = null;
    let end: number;
    if (css[j] === '"' || css[j] === "'") {
      const q = css[j];
      const close = css.indexOf(q, j + 1);
      if (close < 0) break;
      ref = css.slice(j + 1, close);
      end = close + 1;
    } else if (/^url\(/i.test(css.slice(j))) {
      const m = /^url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/i.exec(css.slice(j));
      if (!m) break;
      ref = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      end = j + m[0].length;
    } else {
      break;
    }
    const semi = css.indexOf(';', end);
    if (semi < 0) break;
    const tail = css.slice(end, semi).trim();
    const name = ref !== null ? normalizeLocalRef(ref) : null;
    const content =
      name !== null && name.toLowerCase().endsWith('.css') ? byPath.get(name) : undefined;
    const tailOk =
      !/^supports\s*\(/i.test(tail) && !/^layer\b/i.test(tail) && !/\blayer\s*\(/i.test(tail);
    if (content !== undefined && name !== null && !seen.has(name) && tailOk) {
      const nextSeen = new Set(seen);
      nextSeen.add(name);
      const inner = escapeInlineCss(
        stripLeadingCharset(rewriteCssImports(content, byPath, nextSeen)),
      );
      out += css.slice(i, at);
      out += tail ? `@media ${tail} {\n${inner}\n}` : inner;
      i = semi + 1;
      continue;
    }
    // No se puede inlinar (externo, inexistente, no-css, ciclo,
    // supports()/layer()): se copia tal cual y se sigue buscando
    // más @import en la zona — en CSS real varios @import seguidos
    // son todos válidos.
    out += css.slice(i, semi + 1);
    i = semi + 1;
  }
  out += css.slice(i);
  return out;
}

/**
 * Reescribe los @import de archivos .css del proyecto dentro de cada
 * bloque <style> del documento assemblado (el CSS inlinado desde
 * <link> y los <style> del propio index.html, incluidos los de un
 * <svg> en línea: un @import ahí también resolvería contra la base
 * srcDoc). Corre después de inlinar <link>/<script> y antes de
 * rewriteCssUrls, para que las url(...) del contenido importado se
 * reescriban después como las del resto del CSS. Los <style> dentro
 * de cadenas JS se tratarían igual que en los demás pases (misma
 * salvedad documentada en rewriteNestedSvgCssUrls).
 */
function rewriteCssImportsInDocument(html: string, byPath: Map<string, string>): string {
  return html.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, css: string, close: string) =>
      open + rewriteCssImports(css, byPath) + close,
  );
}

/**
 * data: URL con el contenido de un archivo .json del proyecto, para
 * usarla como especificador de un import JSON (`import data from
 * './data.json' with { type: 'json' }`, see rewriteModuleImports).
 * La codificación es la misma que en moduleDataUri por las mismas
 * cuatro razones: ' cerraría el especificador entrecomillado, ( )
 * dejarían que rewriteCssUrls casara un `url(` literal dentro de la
 * data: URL y < dejaría un `</script` dentro del bloque que la
 * recibe. Al decodificar se recuperan los bytes exactos del JSON.
 */
/**
 * Codifica el contenido de un archivo para vivir dentro de una data:
 * URL entrecomillada en JS o en un atributo HTML. Compartida por
 * jsonDataUri, moduleDataUri y fetchDataUri: encodeURIComponent no
 * escapa ' ( ) ni <, y los cuatro romperían el contenedor — la comilla
 * simple cerraría un especificador entrecomillado con ', los paréntesis
 * dejarían que el pase rewriteCssUrls del documento casara un `url(`
 * literal dentro de la data: URL y lo corrompiera, y un `<` dejaría un
 * `</script` dentro del bloque que recibe la URL. Al decodificar se
 * recuperan los bytes exactos.
 */
function encodeDataUriPayload(content: string): string {
  return encodeURIComponent(content)
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C');
}

function jsonDataUri(content: string): string {
  return `data:application/json,${encodeDataUriPayload(content)}`;
}

/**
 * data: URL con el contenido de un módulo .js del proyecto, con sus
 * propios import relativos reescritos igual (see rewriteModuleImports)
 * — o null cuando no se puede representar (el archivo ya está en la
 * cadena de inlining: un ciclo a → b → a no tiene identidad compartida
 * en URLs por contenido, así que el import cíclico se deja intacto en
 * vez de recursar para siempre; seguirá roto como hoy, pero no cuelga
 * el build de la vista previa).
 */
function moduleDataUri(
  name: string,
  content: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string> = new Set(),
): string | null {
  if (seen.has(name)) return null; // ciclo: ya en la cadena de inlining
  const nextSeen = new Set(seen);
  nextSeen.add(name);
  const rewritten = rewriteModuleImports(content, byPath, nextSeen);
  return `data:text/javascript,${encodeDataUriPayload(rewritten)}`;
}

/**
 * MIME types para los archivos del proyecto que un `fetch()` puede
 * pedir en la vista previa. Son exactamente las extensiones que el
 * validador permite en un proyecto (see validateOps
 * ALLOWED_EXTENSIONS), así que todo archivo fetchable tiene su tipo:
 * el `response.json()` de un .json, el `response.text()` de un .txt o
 * un .md y el `response.blob()` de un .svg dependen de que el tipo
 * sea el del archivo, no un genérico.
 */
const FETCH_MIME: Record<string, string> = {
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.svg': 'image/svg+xml',
};

/**
 * data: URL con el contenido CRUDO de un archivo del proyecto, o null
 * cuando no se puede representar (externo, inexistente, con subcarpeta
 * o de una extensión sin MIME conocido). Crudo a propósito: un fetch
 * devuelve los bytes del archivo, y en el ZIP exportado eso es
 * exactamente lo que devuelve — reescribir los import o las
 * referencias dentro del contenido fetchado cambiaría el texto que el
 * código del proyecto lee (un `fetch('utils.js')` para mostrar el
 * código debe ver el código tal cual, no una versión reescrita).
 */
function fetchDataUri(name: string, content: string): string | null {
  const dot = name.lastIndexOf('.');
  const mime = dot >= 0 ? FETCH_MIME[name.slice(dot).toLowerCase()] : undefined;
  if (!mime) return null;
  return `data:${mime},${encodeDataUriPayload(content)}`;
}

/**
 * Reescribe los `fetch('archivo')` de archivos del proyecto dentro de
 * un JavaScript, sustituyendo la URL relativa por una data: URL con el
 * contenido del archivo (see fetchDataUri).
 *
 * El hueco: un `fetch('./data.json')` dentro del código del proyecto
 * resuelve contra la base about:srcdoc, que no puede resolver nada —
 * el fetch rechaza, el `.then(r => r.json())` nunca llega y la app se
 * queda a medias en silencio mientras el ZIP exportado lo resuelve:
 * el mismo eslabón de la cadena de "la vista previa miente sobre el
 * propio proyecto" (23-11 al 08-12), esta vez en la lectura de datos
 * en vez de en el código o en el marcado — el gemelo del import JSON
 * de ayer, un nivel más hondo: ayer el dato entraba por `import`, hoy
 * entra por `fetch`. Y con una vuelta más: reescribir no bastaba, el
 * propio CSP de la vista previa bloqueaba el fetch a una data: URL —
 * `connect-src` no incluía `data:` (see PREVIEW_CSP) — así que la
 * reescritura va acompañada del permiso en la política.
 *
 * Solo el primer argumento cuando es un literal entrecomillado
 * (`fetch('./data.json')`, también con comillas dobles y con un
 * segundo argumento de opciones). Quedan intactos: externos
 * (`https:…`, `//cdn…`), inexistentes, con subcarpeta, con plantilla
 * (`` fetch(`./${f}.json`) `` — la URL se construye en tiempo de
 * ejecución y no hay un archivo que resolver) y con variable. Un
 * fetch dentro de un comentario o de una cadena se reescribe igual —
 * la misma salvedad documentada en rewriteModuleImports: el valor
 * reescrito sigue siendo una URL válida que devuelve el mismo
 * archivo, así que solo una cadena de prosa que copie la sintaxis
 * exacta de un fetch cambiaría de texto. Idempotente: una data: URL
 * ya reescrita no es una referencia local (see normalizeLocalRef) y
 * se deja tal cual en un segundo pase.
 *
 * Al final aplica también rewriteRequestUrls: `new Request()` y
 * `xhr.open()` son el mismo hueco por otra API (see ahí), y
 * reescribirlos aquí hace que los tres lleguen juntos a cada punto
 * de llamada — módulos importados transitivamente incluidos (see
 * rewriteModuleImports) — sin tocar esos puntos.
 */
function rewriteFetchUrls(js: string, byPath: Map<string, string>): string {
  const rewritten = js.replace(
    /(\bfetch\s*\(\s*)(["'])([^"']+)\2/g,
    (m, prefix: string, quote: string, spec: string) => {
      const name = normalizeLocalRef(spec);
      if (name === null) return m;
      const content = byPath.get(name);
      if (content === undefined) return m;
      const uri = fetchDataUri(name, content);
      if (uri === null) return m;
      return `${prefix}${quote}${uri}${quote}`;
    },
  );
  return rewriteRequestUrls(rewritten, byPath);
}

/**
 * Reescribe las otras dos formas de pedir un archivo del proyecto
 * dentro de un JavaScript — `new Request('./data.json')` y
 * `xhr.open('GET', './data.json')` — sustituyendo la URL relativa
 * por la misma data: URL con el contenido crudo del archivo y su
 * MIME que usa el fetch (see fetchDataUri).
 *
 * El hueco: el siguiente eslabón de la cadena de "la vista previa
 * miente sobre el propio proyecto" (23-11 al 09-12), esta vez en
 * la lectura de datos por otra API — el gemelo exacto del fetch()
 * de ayer: un Request construido con una URL relativa, o un XHR
 * abierto contra ella, resuelven contra la base about:srcdoc, que
 * no puede resolver nada — el `fetch(request)` rechaza o el
 * `xhr.onload` nunca llega y la app se queda a medias en silencio
 * mientras el ZIP exportado los resuelve, con los archivos lado a
 * lado. Sin cambio de CSP: un Request con data: URL y un XHR a una
 * data: URL son fetches de conexión, y `connect-src` ya incluye
 * `data:` desde el lote del 09-12 (see PREVIEW_CSP) — el permiso
 * que abrió el fetch cubre estas dos APIs sin tocar la política.
 *
 * Solo literales entrecomillados que resuelven a un archivo del
 * proyecto. En `new Request('archivo', opciones?)` el primer
 * argumento es la URL y el segundo (opciones) se conserva tal cual,
 * como el segundo argumento del fetch. En `xhr.open(método,
 * 'archivo', async?, usuario?, contraseña?)` la URL es el SEGUNDO
 * argumento: el método (literal entrecomillado o identificador
 * simple, p. ej. `xhr.open(method, './data.json')`) y los
 * argumentos que siguen se conservan. Quedan intactos: externos,
 * inexistentes, con subcarpeta, con plantilla, con variable y con
 * método en plantilla. `window.open` queda fuera a propósito: abrir
 * una ventana no es pedir datos — su segundo argumento es el nombre
 * de la ventana, no una URL — así que un receptor `window`, `self`,
 * `globalThis`, `top` o `parent` no se reescribe (un
 * `window.open('./page.html', '_blank')` seguiría roto como hoy en
 * la vista previa, pero eso es navegación, no lectura de datos, y
 * en el iframe con sandbox sin allow-popups el popup se bloquea de
 * todos modos). La misma salvedad que en rewriteFetchUrls para
 * comentarios y cadenas: el valor reescrito sigue siendo una URL
 * válida que devuelve el mismo archivo. Idempotente por la misma
 * razón: una data: URL no es una referencia local.
 */
function rewriteRequestUrls(js: string, byPath: Map<string, string>): string {
  const WINDOW_RECEIVERS = new Set(['window', 'self', 'globalThis', 'top', 'parent']);
  const toDataUri = (spec: string): string | null => {
    const name = normalizeLocalRef(spec);
    if (name === null) return null;
    const content = byPath.get(name);
    if (content === undefined) return null;
    return fetchDataUri(name, content);
  };
  // new Request('archivo', opciones?): la URL es el primer argumento.
  js = js.replace(
    /(\bnew\s+Request\s*\(\s*)(["'])([^"']+)\2/g,
    (m, prefix: string, quote: string, spec: string) => {
      const uri = toDataUri(spec);
      if (uri === null) return m;
      return `${prefix}${quote}${uri}${quote}`;
    },
  );
  // xhr.open(método, 'archivo', …): la URL es el segundo argumento.
  // El receptor se captura para excluir window.open (see arriba); el
  // método acepta literal entrecomillado o identificador simple.
  js = js.replace(
    /(\b([A-Za-z_$][\w$]*)\s*\.\s*open\s*\(\s*(?:["'][^"']*["']|[A-Za-z_$][\w$]*)\s*,\s*)(["'])([^"']+)\3/g,
    (m, prefix: string, receiver: string, quote: string, spec: string) => {
      if (WINDOW_RECEIVERS.has(receiver)) return m;
      const uri = toDataUri(spec);
      if (uri === null) return m;
      return `${prefix}${quote}${uri}${quote}`;
    },
  );
  return js;
}

/**
 * Reescribe los import de archivos .js y .json del proyecto dentro de
 * un módulo ES, sustituyendo cada especificador relativo por una data:
 * URL con el contenido del archivo importado (see moduleDataUri y
 * jsonDataUri).
 *
 * El hueco: un `<script type="module" src="app.js">` se inlinda en la
 * vista previa tal cual, y un `import { x } from './utils.js'` dentro
 * de app.js resuelve contra la base about:srcdoc, que no puede
 * resolver nada — el import falla, las funciones del módulo no
 * existen y la app se queda a medias en silencio (o con un error de
 * consola) mientras el ZIP exportado funciona: la misma mentira que
 * los arreglos del 23-11 al 06-12, solo que en el JavaScript en vez
 * de en el marcado o en el CSS — y el gemelo exacto del @import de
 * ayer, un nivel más hondo: ayer la referencia vivía en la hoja de
 * estilos, hoy vive en el módulo.
 *
 * Por qué una data: URL y no inlinar el módulo importado en el mismo
 * script: inlinar mezclaría dos módulos en uno (colisiones de nombres,
 * bindings de export) — eso es empaquetar, no reescribir. Una data:
 * URL es un módulo independiente con su propio ámbito, y su contenido
 * ya lleva sus propios import reescritos, así que la cadena entera
 * (app.js → utils.js → helpers.js) resuelve sin tocar la red ni la
 * base srcDoc. Los navegadores basados en Chromium y Firefox importan
 * módulos desde data: URLs; la confirmación en navegador real queda
 * pendiente como en las mejoras anteriores.
 *
 * Formas aceptadas: import estático (`import { x } from './u.js'`,
 * `import './u.js'`, también `import type … from` y la forma sin
 * espacios `import{x}from'…'`), re-export (`export { x } from
 * './u.js'`, `export * from './u.js'`) e import dinámico
 * (`import('./u.js')`). Un import JSON (`import data from
 * './data.json' with { type: 'json' }`, o la forma antigua `assert`,
 * o el dinámico `import('./data.json', { with: { type: 'json' } })`)
 * se reescribe a una `data:application/json,…` con el contenido del
 * archivo — la cláusula de atributos se conserva tal cual, porque el
 * navegador la exige para un módulo JSON. Sin esa cláusula (o con un
 * type distinto de 'json') el .json se deja intacto: sin atributo el
 * import JSON también falla en el ZIP, así que dejarlo es honesto, no
 * una mentira. Quedan intactos: externos (`https:…`, `//cdn…`), bare
 * (`react`), inexistentes, no-js/no-json (`.css`) y los que cierran
 * un ciclo (see moduleDataUri). `import.meta` no se toca (no hay
 * comilla tras `import`). Un import dentro de un comentario o de una
 * cadena se reescribe igual — la misma salvedad documentada en
 * rewriteCssUrls para `url()` dentro de cadenas JS: el valor
 * reescrito sigue siendo un especificador válido que apunta al mismo
 * módulo, así que solo una cadena de prosa que copie la sintaxis
 * exacta de un import cambiaría de texto.
 */
function rewriteModuleImports(
  js: string,
  byPath: Map<string, string>,
  seen: ReadonlySet<string> = new Set(),
): string {
  // ¿La cláusula de atributos (el texto tras el especificador:
  // `with { type: 'json' }`, `assert { … }`, o el objeto de opciones
  // del import dinámico) declara un módulo JSON? Solo se acepta un
  // type entrecomillado con el valor exacto 'json': `type: json`
  // sin comillas es sintaxis válida pero el navegador lo rechaza en
  // tiempo de ejecución, así que no es un import JSON válido.
  const declaresJsonType = (clause: string | undefined): boolean => {
    if (clause === undefined) return false;
    return /\btype\s*:\s*["']json["']/.test(clause);
  };
  const toDataUri = (spec: string, attrs?: string): string | null => {
    const name = normalizeLocalRef(spec);
    if (name === null) return null;
    const content = byPath.get(name);
    if (content === undefined) return null;
    if (name.toLowerCase().endsWith('.js')) {
      return moduleDataUri(name, content, byPath, seen);
    }
    if (name.toLowerCase().endsWith('.json')) {
      if (!declaresJsonType(attrs)) return null;
      return jsonDataUri(content);
    }
    return null;
  };
  const replaceSpecifier = (
    m: string,
    prefix: string,
    quote: string,
    spec: string,
    suffix = '',
    attrs?: string,
  ): string => {
    const uri = toDataUri(spec, attrs);
    if (uri === null) return m;
    return `${prefix}${quote}${uri}${quote}${suffix}`;
  };
  // import estático: `import { x } from './u.js'` o `import './u.js'`,
  // con una cláusula `with { … }` / `assert { … }` opcional tras el
  // especificador (la que hace válido un import JSON). La cláusula se
  // captura sin las comillas que pueda llevar dentro: un `{[^}]*}` no
  // anida, y la cláusula de un import JSON no anida nunca.
  js = js.replace(
    /(\bimport(?:\s*[^'";]*?\s*from\s*|\s*))(["'])([^"']+)\2(\s*(?:\bwith\b|\bassert\b)\s*\{[^}]*\})?/g,
    (m, prefix: string, quote: string, spec: string, clause: string | undefined) =>
      replaceSpecifier(m, prefix, quote, spec, clause ?? '', clause),
  );
  // re-export: `export { x } from './u.js'`, `export * from './u.js'`,
  // con la misma cláusula opcional (`export { data } from
  // './data.json' with { type: 'json' }`).
  js = js.replace(
    /(\bexport\b[^'";]*?\bfrom\s*)(["'])([^"']+)\2(\s*(?:\bwith\b|\bassert\b)\s*\{[^}]*\})?/g,
    (m, prefix: string, quote: string, spec: string, clause: string | undefined) =>
      replaceSpecifier(m, prefix, quote, spec, clause ?? '', clause),
  );
  // import dinámico: `import('./u.js')`, o con opciones
  // `import('./data.json', { with: { type: 'json' } })` — el objeto
  // de opciones anida un nivel (`with: { … }`), así que el patrón
  // admite un nivel de llaves dentro. La cláusula que se comprueba
  // es todo el objeto de opciones.
  js = js.replace(
    /(\bimport\s*\(\s*)(["'])([^"']+)\2((?:\s*,\s*\{(?:[^{}]|\{[^{}]*\})*\})?\s*\))/g,
    (m, prefix: string, quote: string, spec: string, suffix: string) =>
      replaceSpecifier(m, prefix, quote, spec, suffix, suffix),
  );
  // Un fetch() dentro del mismo módulo tiene el mismo hueco que sus
  // import (resuelve contra about:srcdoc): se reescribe aquí para
  // que cubra también los módulos importados transitivamente — el
  // contenido de un módulo inlinado como data: URL pasa por esta
  // función (see moduleDataUri) — no solo el módulo de entrada.
  return rewriteFetchUrls(js, byPath);
}

/**
 * Reescribe los import de archivos .js del proyecto dentro de los
 * bloques <script type="module"> escritos en el propio index.html —
 * el mismo hueco que en un módulo inlinado desde <script src>, solo
 * que el módulo vive ya en el documento: su `import './utils.js'`
 * también resuelve contra about:srcdoc y también falla en silencio.
 * Corre antes de inlinar los <script src>, para no volver a escanear
 * los bloques que ese pase crea (sus import ya se reescribieron con
 * su propia cadena `seen`, que incluye el archivo inlinado: un
 * auto-import dejado intacto ahí no debe reescribirse aquí con una
 * cadena vacía en una segunda instancia del mismo módulo).
 * Los scripts clásicos (sin type="module") no se tocan: un `import`
 * ahí es un error de sintaxis de todos modos.
 */
function rewriteInlineModuleImports(html: string, byPath: Map<string, string>): string {
  return html.replace(
    /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi,
    (m, attrs: string, body: string) => {
      if (/\bsrc\s*=/.test(attrs)) return m; // con src: lo inlina el pase de <script src>
      const type = attrValue(`<script ${attrs}>`, 'type');
      if (type === null || type.trim().toLowerCase() !== 'module') return m;
      const rewritten = rewriteModuleImports(body, byPath);
      return rewritten === body ? m : `<script${attrs}>${rewritten}</script>`;
    },
  );
}

/**
 * Reescribe los `fetch('archivo')` de archivos del proyecto dentro de
 * los bloques <script> escritos en el propio index.html — el mismo
 * hueco que en un módulo inlinado desde <script src>, solo que el
 * código vive ya en el documento: su `fetch('./data.json')` también
 * resuelve contra about:srcdoc y también falla en silencio. Cubre
 * todos los bloques sin src (clásicos y de módulo: los de módulo ya
 * pasaron por rewriteInlineModuleImports, que reescribe sus fetch
 * dentro de rewriteModuleImports, y reescribir una data: URL es un
 * no-op — see rewriteFetchUrls). `new Request()` y `xhr.open()` van
 * dentro del mismo pase (see rewriteRequestUrls, llamado al final de
 * rewriteFetchUrls), así que un bloque en línea con un Request o un
 * XHR se reescribe igual sin tocar este pase. Corre después de
 * rewriteInlineModuleImports y antes de inlinar los <script src>,
 * para no volver a escanear los bloques que ese pase crea.
 */
function rewriteInlineScriptFetches(html: string, byPath: Map<string, string>): string {
  return html.replace(
    /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi,
    (m, attrs: string, body: string) => {
      if (/\bsrc\s*=/.test(attrs)) return m; // con src: lo inlina el pase de <script src>
      // Solo JavaScript: un bloque type="application/json" (o
      // cualquier otro tipo no-JS) es datos, no código — un
      // `fetch('…')` dentro de su texto no es una llamada.
      const type = attrValue(`<script ${attrs}>`, 'type');
      if (
        type !== null &&
        !['module', 'text/javascript', 'application/javascript', 'text/ecmascript'].includes(
          type.trim().toLowerCase(),
        )
      ) {
        return m;
      }
      const rewritten = rewriteFetchUrls(body, byPath);
      return rewritten === body ? m : `<script${attrs}>${rewritten}</script>`;
    },
  );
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
 * way. Un @import "base.css" dentro del CSS del proyecto (el inlinado
 * desde <link> o un <style> del propio index.html) se resuelve
 * inlinando el archivo importado (see rewriteCssImportsInDocument):
 * dejado tal cual resolvería contra la base about:srcdoc y sus reglas
 * faltarían en la vista previa mientras el ZIP las aplica. Un
 * `import './utils.js'` dentro de un módulo ES — el inlinado desde
 * <script type="module" src> o un <script type="module"> escrito en
 * el propio index.html — se resuelve igual reescribiendo el
 * especificador a una data: URL con el contenido del archivo
 * importado (see rewriteModuleImports): dejado tal cual resolvería
 * contra la misma base y fallaría en silencio mientras el ZIP lo
 * resuelve. Un import JSON con su atributo (`import data from
 * './data.json' with { type: 'json' }`) se resuelve igual, a una
 * data:application/json con el contenido del archivo (see
 * jsonDataUri): sin él el import fallaba en la vista previa mientras
 * el ZIP lo resolvía, el mismo hueco un nivel más hondo. Un
 * `fetch('./data.json')` dentro del código del proyecto — en un
 * módulo, en un script clásico o en un bloque en línea — se resuelve
 * igual, a una data: URL con el contenido crudo del archivo y su
 * MIME (see rewriteFetchUrls): sin él el fetch rechazaba en la vista
 * previa mientras el ZIP lo resolvía, el mismo hueco un nivel más
 * hondo todavía, en la lectura de datos. Y las otras dos APIs que
 * piden un archivo — `new Request('./data.json')` y
 * `xhr.open('GET', './data.json')` — se resuelven igual (see
 * rewriteRequestUrls): sin ellas el Request o el XHR fallaban en
 * silencio en la vista previa mientras el ZIP los resolvía, el
 * mismo hueco por otra API. Y la propia política CSP de la vista
 * previa tuvo que abrir `data:` en `connect-src` (y en
 * `script-src`, para los import de módulo de los lotes anteriores) —
 * sin ese permiso el navegador bloquearía la data: URL que la propia
 * vista previa emite (see PREVIEW_CSP) — el permiso que abrió el
 * fetch cubre también el Request y el XHR, que son fetches de
 * conexión bajo la misma directiva.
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

  // import './utils.js' dentro de un <script type="module"> escrito
  // en el propio index.html: se reescribe antes de inlinar los
  // <script src>, para no volver a escanear los bloques que ese pase
  // crea (see rewriteInlineModuleImports).
  html = rewriteInlineModuleImports(html, byPath);

  // fetch('./data.json') dentro de un <script> escrito en el propio
  // index.html (clásico o de módulo): se reescribe igual antes de
  // inlinar los <script src> (see rewriteInlineScriptFetches).
  html = rewriteInlineScriptFetches(html, byPath);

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
      // En un módulo, los import relativos del archivo inlinado se
      // reescriben a data: URLs con el contenido del archivo
      // importado (see rewriteModuleImports): dejados tal cual
      // resolverían contra la base about:srcdoc y fallarían en
      // silencio, mientras el ZIP exportado los resuelve. `seen`
      // arranca con el propio archivo, así que un auto-import (o un
      // ciclo) se deja intacto en vez de recursar para siempre. En
      // un script clásico no hay import válidos, así que no se toca.
      // Los fetch() del archivo se reescriben en ambos casos (see
      // rewriteFetchUrls): en un módulo van dentro de
      // rewriteModuleImports; en un clásico van aquí, porque un
      // fetch('./data.json') también resuelve contra about:srcdoc y
      // también falla en silencio mientras el ZIP lo resuelve. Los
      // `new Request()` y `xhr.open()` del archivo van dentro del
      // mismo pase (see rewriteRequestUrls): el mismo hueco por otra
      // API, en ambos casos igual.
      const isModule = type !== null && type.trim().toLowerCase() === 'module';
      const name = normalizeLocalRef(src);
      const body =
        isModule && name !== null
          ? rewriteModuleImports(js, byPath, new Set([name]))
          : rewriteFetchUrls(js, byPath);
      return `<script${attrs}>\n/* inlined from ${escapeComment(normalizeLocalRef(src) ?? src)} */\n${escapeInlineJs(body)}\n</script>`;
    },
  );

  // @import "base.css" dentro del CSS del proyecto: se resuelve
  // inlinando el archivo importado (see rewriteCssImportsInDocument)
  // antes de que rewriteCssUrls reescriba las url(...) del contenido
  // importado, y antes de rewriteSvgUseRefs para que el <defs> que
  // este añade vea ya el CSS final.
  html = rewriteCssImportsInDocument(html, byPath);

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
