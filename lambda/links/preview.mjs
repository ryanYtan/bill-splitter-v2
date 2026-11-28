// Link previews: what Discord, Telegram, WhatsApp and the like show for a pasted share link. A CloudFront Function on
// `/tools/bill-splitter*` sends their bots here, as `…/api/preview/s/<id>` or `…/api/preview/share/<token>` (the
// path, since that behaviour's cache key leaves out the query string), and everyone else to the app. The bill is
// decoded and summed with the app's own code, which esbuild bundles from ../../src.
import { decompressFromBase64Url } from '../../src/share/codec.ts'
import { parseBill } from '../../src/share/format.ts'
import { describeBill, GENERIC_PREVIEW, previewPage } from '../../src/share/preview.ts'

const PAGE_URL = process.env.PAGE_URL ?? 'https://anmitsu.dev/tools/bill-splitter/'
export const PREVIEW_PATH = /\/api\/preview\/(s|share)\/([A-Za-z0-9_-]+)$/

const page = (preview, url, maxAge) => ({
  statusCode: 200,
  // CloudFront keeps the page for maxAge; a short link's bill never changes, so it can be kept a while
  headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': `public, max-age=${maxAge}` },
  body: previewPage(preview, url),
})

/** kind is 's' (a short link id) or 'share' (the token itself); readToken looks up a short link's token. */
export const linkPreview = async (kind, value, readToken) => {
  const url = `${PAGE_URL}?${kind}=${value}`
  const token = kind === 'share' ? value : await readToken(value)
  if (!token) {
    // Expired or never existed: the app's own blurb, and soon looked at again in case it was a fluke
    return page(GENERIC_PREVIEW, url, 60)
  }
  try {
    return page(describeBill(parseBill(await decompressFromBase64Url(token))), url, 3600)
  } catch {
    return page(GENERIC_PREVIEW, url, 60)
  }
}
