// The summary a chat app shows when a share link is pasted into it (Discord, Telegram, WhatsApp, Slack and so on).
// Not used by the app itself: the `lambda/links` function bundles this module and answers link-preview bots with
// `previewPage`, which a CloudFront Function sends them to instead of the app (see CLAUDE.md, Link previews).
import BigNumber from 'bignumber.js'
import { computeBill } from '../bill/calc'
import { formatMoney } from '../bill/money'
import type { BillData } from '../bill/types'

export type Preview = { title: string; description: string }

// People listed before the rest are summed up as "and N more", so the description stays short
const MAX_PEOPLE = 8
// Per-user rounding can leave a cent or two between the shares and the total; more than this is unassigned items
const ROUNDING_SLACK = new BigNumber('0.05')
// The anmitsu.dev coral accent, which Discord uses for the embed's side bar
const THEME_COLOR = '#e57a5a'

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const splitWays = (people: number) => (people === 0 ? '' : people === 1 ? ' for 1 person' : `, split ${people} ways`)

export const GENERIC_PREVIEW: Preview = { title: 'Bill Splitter', description: 'Split a bill between friends, with service charge and GST.' }

/** A one-line title and a few lines saying who owes what. */
export const describeBill = (data: BillData): Preview => {
  const totals = computeBill(data)
  const payer = data.users.find(user => user.id === data.payer)
  const owing = data.users.filter(user => user.id !== payer?.id && totals.shares.get(user.id)?.isGreaterThan(0))

  const lines: string[] = []
  if (payer) {
    lines.push(`Paid by ${payer.name}`)
  }
  for (const user of owing.slice(0, MAX_PEOPLE)) {
    const share = formatMoney(totals.shares.get(user.id)!)
    lines.push(payer ? `${user.name} owes ${share}` : `${user.name}: ${share}`)
  }
  if (owing.length > MAX_PEOPLE) {
    const more = owing.length - MAX_PEOPLE
    lines.push(`and ${more} more ${more === 1 ? 'person' : 'people'}`)
  }

  const shared = [...totals.shares.values()].reduce((sum, share) => sum.plus(share), new BigNumber(0))
  const unassigned = totals.total.minus(shared)
  if (unassigned.isGreaterThan(ROUNDING_SLACK)) {
    lines.push(`${formatMoney(unassigned)} not split yet`)
  }

  const details = [plural(data.items.length, 'item')]
  if (data.serviceTax.enable) {
    details.push(`${data.serviceTax.percentage.toFixed()}% service charge`)
  }
  if (data.gstTax.enable) {
    details.push(`${data.gstTax.percentage.toFixed()}% GST`)
  }
  if (totals.discount.isGreaterThan(0)) {
    details.push(`${formatMoney(totals.discount)} off`)
  }
  lines.push(details.join(' · '))

  return { title: `🧾 ${formatMoney(totals.total)} bill${splitWays(data.users.length)}`, description: lines.join('\n') }
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

/** A page with only the tags link-preview bots read, plus a link for anyone who opens it directly. */
export const previewPage = (preview: Preview, url: string): string => {
  const title = escapeHtml(preview.title)
  // Line breaks as character references, so they survive inside the attribute
  const description = escapeHtml(preview.description).replace(/\n/g, '&#10;')
  const href = escapeHtml(url)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Bill Splitter">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${href}">
<meta name="twitter:card" content="summary">
<meta name="theme-color" content="${THEME_COLOR}">
</head>
<body><a href="${href}">${title}</a></body>
</html>
`
}
