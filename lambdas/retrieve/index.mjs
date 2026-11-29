// dashfiles-retrieve: GET /f/{fileId}
//
//   /f/{id}               preview page (image, video, audio, PDF, text) with a download button
//   /f/{id}?download=1    counts a download, then redirects to the file as an attachment
//   /f/{id}?raw=1         redirects to the file inline (used for link-preview images)
//   /f/{id}?info=1        JSON metadata for the file
//
// Every route checks the object still exists in S3 first, so a missing or expired
// file gets a clear "not available" page instead of S3's NoSuchKey XML.

import { readFileSync } from 'node:fs';
import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const REGION = process.env.AWS_REGION || 'eu-north-1';
const BUCKET = process.env.BUCKET_NAME;
const TABLE = process.env.TABLE_NAME;
const SITE = 'https://dashfiles.co';
// Set EXPIRY_DAYS only if the bucket has a matching lifecycle rule; 0 means files have no fixed expiry
const EXPIRY_DAYS = Number(process.env.EXPIRY_DAYS || 0);
const SIGNED_TTL = 3600;
const TEXT_PREVIEW_LIMIT = 512 * 1024;

const s3 = new S3Client({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const CSS = readFileSync(new URL('./df.css', import.meta.url), 'utf8');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function formatBytes(b) {
    if (!b && b !== 0) return '';
    const u = ['bytes', 'KB', 'MB', 'GB'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${i === 0 ? b : b.toFixed(b < 10 ? 1 : 0)} ${u[i]}`;
}
// JSON for inline <script>: escape < so a filename can't close the script tag
const jsStr = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const fmtDate = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' });
const extOf = (name) => (/\.([a-z0-9]{1,5})$/i.exec(name || '') || [])[1]?.toLowerCase() || '';

function kindOf(type, ext) {
    type = (type || '').toLowerCase();
    if (/^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(type)) return 'image';
    if (/^video\/(mp4|webm|quicktime|x-m4v)$/.test(type) || /^(mp4|webm|mov|m4v)$/.test(ext)) return 'video';
    if (/^audio\//.test(type) || /^(mp3|m4a|wav|ogg|aac|flac)$/.test(ext)) return 'audio';
    if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (/^text\//.test(type) || /^application\/(json|xml)$/.test(type) || /^(txt|md|csv|json|log|xml|yml|yaml|ini)$/.test(ext)) return 'text';
    return 'other';
}
const kindLabel = { image: 'Image', video: 'Video', audio: 'Audio', pdf: 'PDF', text: 'Text file', other: 'File' };

// Safe Content-Disposition: ASCII fallback plus RFC 5987 UTF-8 name
function disposition(type, name) {
    const ascii = String(name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name || 'file')}`;
}

async function signed(item, mode) {
    // SVG and HTML are always downloaded, never rendered inline from our bucket
    const risky = /svg|html|xml|javascript/i.test(item.contentType || '');
    const inline = mode === 'inline' && !risky;
    return getSignedUrl(s3, new GetObjectCommand({
        Bucket: BUCKET,
        Key: item.s3Key,
        ResponseContentDisposition: disposition(inline ? 'inline' : 'attachment', item.originalName),
        ...(inline ? {} : { ResponseContentType: item.contentType || 'application/octet-stream' }),
    }), { expiresIn: SIGNED_TTL });
}

async function exists(key) {
    try {
        await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
        return true;
    } catch (err) {
        const code = err?.$metadata?.httpStatusCode;
        if (code === 404 || code === 403 || err?.name === 'NotFound') return false;
        throw err;
    }
}

const bump = (fileId, field) => ddb.send(new UpdateCommand({
    TableName: TABLE, Key: { fileId },
    UpdateExpression: `ADD ${field} :one`,
    ExpressionAttributeValues: { ':one': 1 },
})).catch((e) => console.error(`Failed to bump ${field}`, e));

const baseHeaders = {
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
};
const html = (statusCode, body) => ({ statusCode, headers: { ...baseHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, body });
const json = (statusCode, obj) => ({ statusCode, headers: { ...baseHeaders, 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });
const redirect = (url) => ({ statusCode: 302, headers: { ...baseHeaders, Location: url, 'Cache-Control': 'no-store' }, body: '' });

// ---------- page shell ----------
const MARK = '<svg class="df-brand__mark" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="15" fill="#6c5ce7"/><path d="M19 17h12.5C42 17 48 23.5 48 32s-6 15-16.5 15H19z" fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round"/><path d="M30 32h9" stroke="#fff" stroke-width="6" stroke-linecap="round"/></svg>';

const PAGE_CSS = `
body { min-height: 100dvh; }
.pv { padding: 20px 0 calc(120px + env(safe-area-inset-bottom)); max-width: 880px; margin: 0 auto; }
@media (min-width: 900px) { .pv { padding: 56px 0 96px; } }
.pv__head { display: flex; align-items: flex-start; gap: 14px; margin-bottom: 20px; }
.pv__badge { flex-shrink: 0; width: 44px; height: 44px; border-radius: 10px; display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--df-hairline); background: var(--df-surface); font-family: "Geist Mono", ui-monospace, monospace;
  font-size: 0.6875rem; font-weight: 500; color: var(--df-ink-2); }
.pv__title { min-width: 0; flex: 1; }
.pv__name { font-size: 1.25rem; font-weight: 500; letter-spacing: -0.015em; line-height: 1.3; color: var(--df-ink); overflow-wrap: anywhere;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
@media (min-width: 600px) { .pv__name { font-size: 1.625rem; } }
.pv__meta { margin-top: 4px; font-size: 0.875rem; color: var(--df-ink-3); font-variant-numeric: tabular-nums; }
.pv__stage { position: relative; overflow: hidden; background: var(--df-surface); border: 1px solid var(--df-hairline); border-radius: 12px;
  box-shadow: var(--df-shot-shadow); display: flex; align-items: center; justify-content: center; min-height: 200px; }
@media (max-width: 599px) { .pv__stage { margin: 0 -24px; border-radius: 0; border-left: 0; border-right: 0; box-shadow: none; } }
.pv__stage img, .pv__stage video { display: block; width: 100%; height: auto; max-height: 75dvh; object-fit: contain; }
.pv__stage video { background: #000; aspect-ratio: 16 / 9; }
.pv__stage audio { width: calc(100% - 40px); margin: 48px 20px; }
.pv__stage iframe { width: 100%; height: 80dvh; border: 0; background: #fff; }
.pv__stage pre { margin: 0; width: 100%; max-height: 70dvh; overflow: auto; padding: 20px; font-family: "Geist Mono", ui-monospace, monospace;
  font-size: 0.8125rem; line-height: 1.6; color: var(--df-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.pv__empty { text-align: center; padding: 48px 24px; }
.pv__empty .pv__badge { margin: 0 auto 16px; width: 56px; height: 56px; font-size: 0.8125rem; }
.pv__empty .df-h3 { margin-bottom: 6px; }
.pv__empty p { color: var(--df-ink-2); font-size: 0.9375rem; max-width: 380px; margin: 0 auto; }
.pv__empty .df-btn { margin-top: 20px; }
.pv__actions { display: flex; gap: 10px; margin-top: 20px; }
.pv__actions .df-btn { min-height: 44px; }
.pv__primary { flex: 1; }
@media (min-width: 600px) { .pv__primary { flex: 0 0 auto; } }
@media (max-width: 599px) {
  .pv__actions { position: fixed; left: 0; right: 0; bottom: 0; z-index: 90; margin: 0; padding: 12px 16px calc(12px + env(safe-area-inset-bottom));
    background: var(--df-nav-bg); -webkit-backdrop-filter: blur(24px); backdrop-filter: blur(24px); border-top: 1px solid var(--df-hairline); }
  .pv__actions .df-btn { min-height: 48px; font-size: 1rem; }
  .pv__icon-btn { width: 48px; padding: 0 !important; flex: 0 0 48px; }
}
.pv__icon-btn svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.pv__icon-btn .pv__label { display: none; }
@media (min-width: 600px) { .pv__icon-btn .pv__label { display: inline; } }
.pv__note { margin-top: 16px; font-size: 0.8125rem; color: var(--df-ink-3); }
.pv__cta { margin-top: 48px; padding-top: 32px; border-top: 1px dashed var(--df-hairline-strong); display: flex; flex-direction: column; gap: 16px; }
@media (min-width: 600px) { .pv__cta { flex-direction: row; align-items: center; justify-content: space-between; } }
.pv__cta p { color: var(--df-ink-2); font-size: 0.9375rem; }
.pv__cta strong { color: var(--df-ink); font-weight: 500; display: block; font-size: 1.0625rem; }
.pv__toast { position: fixed; left: 50%; bottom: calc(96px + env(safe-area-inset-bottom)); z-index: 120; transform: translate(-50%, 8px); opacity: 0;
  pointer-events: none; background: var(--df-btn-bg); color: var(--df-btn-ink); font-size: 0.875rem; font-weight: 500; padding: 8px 14px;
  border-radius: 999px; transition: opacity 200ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1); }
@media (min-width: 600px) { .pv__toast { bottom: 32px; } }
.pv__toast.is-on { opacity: 1; transform: translate(-50%, 0); }
.df-footer { padding-bottom: calc(40px + 76px + env(safe-area-inset-bottom)); }
@media (min-width: 600px) { .df-footer { padding-bottom: 40px; } }
`;

function shell({ title, description, og = '', body, script = '' }) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="noindex, nofollow">
<meta property="og:site_name" content="DashFiles">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
${og}
<meta name="theme-color" content="#08080d" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<link rel="icon" type="image/svg+xml" href="${SITE}/favicon.svg">
<link rel="apple-touch-icon" href="${SITE}/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400..700&family=Geist+Mono:wght@400..500&display=swap">
<script>(function(){var t;try{t=localStorage.getItem('dashfiles-theme')}catch(e){}if(!t)t=window.matchMedia&&matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';document.documentElement.setAttribute('data-theme',t)})();
function pvFail(el,title,text){var w=document.createElement('div');w.className='pv__empty';var h=document.createElement('h2');h.className='df-h3';h.textContent=title;var p=document.createElement('p');p.textContent=text;w.append(h,p);el.replaceWith(w)}</script>
<style>${CSS}${PAGE_CSS}</style>
</head>
<body>
<a class="df-skip" href="#main">Skip to content</a>
<header class="df-nav"><div class="df-nav__inner">
  <a class="df-brand" href="${SITE}/" aria-label="DashFiles home">${MARK}<span>DashFiles</span></a>
  <nav class="df-nav__links" aria-label="Main">
    <a class="df-nav__link" href="${SITE}/?ref=share">Share a file</a>
    <button class="theme-toggle" type="button" id="themeToggle" aria-label="Switch between light and dark theme"><span class="theme-indicator">
      <svg class="theme-icon sun-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.25"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/></svg>
      <svg class="theme-icon moon-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/></svg>
    </span></button>
  </nav>
</div></header>
<main id="main" class="df-hero-light"><div class="df-container"><div class="pv">
${body}
  <section class="pv__cta" aria-label="Share your own file">
    <p><strong>Need to send a file?</strong>Get a link and a QR code in seconds. No account needed.</p>
    <a class="df-btn df-btn--outlined" href="${SITE}/?ref=share">Share a file</a>
  </section>
</div></div></main>
<footer class="df-footer"><div class="df-container">
  <div class="df-footer__row">
    <div class="df-footer__brand"><a class="df-brand" href="${SITE}/" aria-label="DashFiles home">${MARK}<span>DashFiles</span></a><p>Drop a file, get a link. No account, no ads.</p></div>
    <ul class="df-footer__links"><li><a href="${SITE}/">Upload a file</a></li><li><a href="${SITE}/about">About</a></li><li><a href="${SITE}/privacy">Terms</a></li></ul>
  </div>
  <hr class="df-footer__rule">
  <p class="df-footer__legal">&copy; ${new Date().getFullYear()} DashFiles. We may remove files, but we don’t usually.</p>
</div></footer>
<div class="pv__toast" id="pvToast" role="status" aria-live="polite"></div>
<script>
document.getElementById('themeToggle').addEventListener('click',function(){var r=document.documentElement,n=r.getAttribute('data-theme')==='light'?'dark':'light';r.classList.add('df-theme-switching');r.setAttribute('data-theme',n);try{localStorage.setItem('dashfiles-theme',n)}catch(e){}setTimeout(function(){r.classList.remove('df-theme-switching')},300)});
${script}
</script>
</body>
</html>`;
}

function messagePage(statusCode, title, message) {
    return html(statusCode, shell({
        title: `${title} - DashFiles`,
        description: message,
        body: `
  <div class="pv__head"><span class="pv__badge" aria-hidden="true">?</span><div class="pv__title"><h1 class="pv__name">${esc(title)}</h1><p class="pv__meta">${esc(message)}</p></div></div>
  <div class="pv__stage"><div class="pv__empty"><span class="pv__badge" aria-hidden="true">?</span><h2 class="df-h3">Nothing to show</h2>
    <p>Ask the person who sent you the link to upload it again.</p>
    <a class="df-btn df-btn--primary" href="${SITE}/?ref=missing">Share a file</a></div></div>`,
    }));
}

const empty = (badge, title, text, extra = '') =>
    `<div class="pv__empty"><span class="pv__badge" aria-hidden="true">${esc(badge)}</span><h2 class="df-h3">${esc(title)}</h2><p>${esc(text)}</p>${extra}</div>`;

// ---------- handler ----------
export const handler = async (event) => {
    const fileId = event.pathParameters?.fileId || '';
    const q = event.queryStringParameters || {};
    const wantsJson = q.info === '1';

    if (!UUID.test(fileId)) {
        return wantsJson ? json(400, { available: false, error: 'invalid_id' })
            : messagePage(400, 'This link isn’t valid', 'Check you have copied the whole link.');
    }

    try {
        const { Item: item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: { fileId } }));
        if (!item) {
            return wantsJson ? json(404, { available: false })
                : messagePage(404, 'This file isn’t available', 'It may have been removed.');
        }

        if (!(await exists(item.s3Key))) {
            return wantsJson ? json(410, { available: false })
                : messagePage(410, 'This file isn’t available', 'It may not have finished uploading, or it has been removed.');
        }

        const uploaded = new Date(item.uploadDate);
        const expires = EXPIRY_DAYS > 0 ? new Date(uploaded.getTime() + EXPIRY_DAYS * 86400000) : null;
        const name = item.originalName || 'Shared file';
        const ext = extOf(name);
        const kind = kindOf(item.contentType, ext);

        if (wantsJson) {
            return json(200, { available: true, name, type: item.contentType, size: item.fileSize, uploaded: item.uploadDate, expires: expires ? expires.toISOString() : null, kind });
        }
        if (q.download === '1' || q.download === 'true') {
            await bump(fileId, 'downloadCount');
            return redirect(await signed(item, 'attachment'));
        }
        if (q.raw === '1') {
            return redirect(await signed(item, 'inline'));
        }

        // ----- preview page -----
        await bump(fileId, 'viewCount');
        const domain = event.requestContext?.domainName || 'api.dashfiles.co';
        const pageUrl = `https://${domain}/f/${fileId}`;
        const rawUrl = `${pageUrl}?raw=1`;
        const downloadUrl = `${pageUrl}?download=1`;
        const inlineUrl = kind === 'other' ? '' : await signed(item, 'inline');
        const sizeText = formatBytes(item.fileSize);
        const meta = [sizeText, expires ? `Available until ${fmtDate(expires)}` : `Shared ${fmtDate(uploaded)}`].filter(Boolean).join(' · ');
        const description = `${kindLabel[kind]}${sizeText ? ` · ${sizeText}` : ''} · Shared with DashFiles`;

        let og = `<meta property="og:url" content="${esc(pageUrl)}">\n`;
        if (kind === 'image') {
            og += `<meta property="og:type" content="website">\n<meta property="og:image" content="${esc(rawUrl)}">\n<meta property="og:image:alt" content="${esc(name)}">\n<meta name="twitter:card" content="summary_large_image">`;
        } else if (kind === 'video') {
            og += `<meta property="og:type" content="video.other">\n<meta property="og:video" content="${esc(rawUrl)}">\n<meta property="og:video:secure_url" content="${esc(rawUrl)}">\n<meta property="og:video:type" content="${esc(item.contentType)}">\n<meta property="og:image" content="${SITE}/og-image.png">\n<meta name="twitter:card" content="summary_large_image">`;
        } else {
            og += `<meta property="og:type" content="website">\n<meta property="og:image" content="${SITE}/og-image.png">\n<meta name="twitter:card" content="summary_large_image">`;
        }

        let stage;
        if (kind === 'image') {
            stage = `<img src="${esc(inlineUrl)}" alt="${esc(name)}" decoding="async" onerror="pvFail(this,'No preview for this image','You can still download it.')">`;
        } else if (kind === 'video') {
            // playsinline stops iOS forcing full screen; #t=0.1 makes Safari draw the first frame
            stage = `<video src="${esc(inlineUrl)}#t=0.1" controls playsinline preload="metadata" onerror="pvFail(this,'This video can’t play here','Your browser may not support this format. Download it to watch.')"></video>`;
        } else if (kind === 'audio') {
            stage = `<audio src="${esc(inlineUrl)}" controls preload="metadata"></audio>`;
        } else if (kind === 'pdf') {
            stage = `<iframe src="${esc(inlineUrl)}" title="${esc(name)}" data-pdf></iframe>`;
        } else if (kind === 'text' && item.fileSize <= TEXT_PREVIEW_LIMIT) {
            stage = `<pre id="pvText" data-src="${esc(inlineUrl)}">Loading…</pre>`;
        } else {
            stage = empty(ext || 'file', 'No preview for this file type', 'Download it to open it on your device.');
        }

        const body = `
  <div class="pv__head">
    <span class="pv__badge" aria-hidden="true">${esc((ext || 'file').slice(0, 4))}</span>
    <div class="pv__title"><h1 class="pv__name">${esc(name)}</h1><p class="pv__meta">${esc(meta)}</p></div>
  </div>
  <div class="pv__stage" id="pvStage">${stage}</div>
  <div class="pv__actions">
    <a class="df-btn df-btn--primary df-btn--lg pv__primary" href="${esc(downloadUrl)}">Download${sizeText ? ` · ${esc(sizeText)}` : ''}</a>
    <button class="df-btn df-btn--outlined pv__icon-btn" id="pvShare" type="button" aria-label="Share link" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v13M7 8l5-5 5 5M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/></svg><span class="pv__label">Share</span></button>
    <button class="df-btn df-btn--outlined pv__icon-btn" id="pvCopy" type="button" aria-label="Copy link">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg><span class="pv__label">Copy link</span></button>
  </div>
  <p class="pv__note">Anyone with this link can open the file.</p>`;

        const script = `
(function(){
  var url=${jsStr(pageUrl)}, name=${jsStr(name)};
  var touch=matchMedia('(pointer: coarse)').matches, toast=document.getElementById('pvToast');
  function say(m){toast.textContent=m;toast.classList.add('is-on');clearTimeout(say.t);say.t=setTimeout(function(){toast.classList.remove('is-on')},1800)}
  var sb=document.getElementById('pvShare');
  if(navigator.share&&touch){sb.hidden=false;sb.addEventListener('click',function(){navigator.share({title:name,url:url}).catch(function(){})})}
  document.getElementById('pvCopy').addEventListener('click',function(){
    if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(url).then(function(){say('Link copied')},function(){prompt('Copy this link',url)})}else{prompt('Copy this link',url)}
  });
  // Phones can't scroll an embedded PDF well, so hand over to the browser's own viewer
  var pdf=document.querySelector('iframe[data-pdf]');
  if(pdf&&touch){var s=document.getElementById('pvStage');s.innerHTML=${jsStr(empty('pdf', 'PDF document', 'Open it in your browser’s viewer, or download a copy.'))};var a=document.createElement('a');a.className='df-btn df-btn--outlined';a.href=pdf.src;a.target='_blank';a.rel='noopener';a.textContent='Open PDF';s.firstChild.appendChild(a)}
  var t=document.getElementById('pvText');
  if(t){fetch(t.dataset.src).then(function(r){if(!r.ok)throw 0;return r.text()}).then(function(x){t.textContent=x}).catch(function(){t.textContent='No preview available. Download the file to open it.'})}
})();`;

        return html(200, shell({ title: `${name} - DashFiles`, description, og, body, script }));
    } catch (err) {
        console.error('Retrieve error', err);
        return wantsJson ? json(500, { error: 'server_error' })
            : messagePage(500, 'Something went wrong', 'Please try the link again in a moment.');
    }
};
