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

/** data: URI for a project image file, or null when it cannot be embedded. */
function imageDataUri(name: string, content: string): string | null {
  const dot = name.lastIndexOf('.');
  const mime = dot >= 0 ? IMAGE_MIME[name.slice(dot).toLowerCase()] : undefined;
  if (!mime) return null;
  // encodeURIComponent escapes quotes, # and % as well, so the URI is
  // safe inside a quoted attribute value and inside url(...).
  return `data:${mime},${encodeURIComponent(content)}`;
}

/**
 * data: URI for a local reference that points at an embeddable project
 * image, or null when the reference is external, has subfolders, points
 * at a missing file, or is not an image we can embed. Shares the exact
 * resolution rules of resolveLocalFile (see normalizeLocalRef).
 */
function resolveImageDataUri(ref: string, byPath: Map<string, string>): string | null {
  const name = normalizeLocalRef(ref);
  if (name === null) return null;
  const content = byPath.get(name);
  if (content === undefined) return null;
  return imageDataUri(name, content);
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
      // <use href="…"> is deliberately NOT rewritten here: its value
      // usually carries a fragment (#symbol) that selects one element
      // inside the referenced file, and embedding the file as a data:
      // URI would drop that fragment (resolveImageDataUri resolves by
      // file name) — a different fix, with its own browser-support
      // questions for data: URI <use> targets.
      return tag.replace(
        /\b((?:xlink:)?href)\s*=\s*(["'])([^"']*)\2/gi,
        (m, attr: string, quote: string, ref: string) => {
          const uri = resolveImageDataUri(ref, byPath);
          if (uri === null) return m;
          return `${attr}=${quote}${uri}${quote}`;
        },
      );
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
function rewriteCssUrls(html: string, byPath: Map<string, string>): string {
  return html.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi,
    (match, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
      const ref = (dq ?? sq ?? uq ?? '').trim();
      const uri = resolveImageDataUri(ref, byPath);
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
 * rewriteCssUrls.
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
