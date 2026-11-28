import BigNumber from 'bignumber.js'
import type { NewItem } from '../bill/types'
import { lineItem, mergeItem } from './line-item'

export type ParsedItem = NewItem

// Lines that are part of a receipt but are not purchasable items.
const NON_ITEM = /\b(sub\s*-?\s*total|total|gst|tax|svc|service|charge|change|cash|visa|master(card)?|nets|amex|amount|rounding|balance|tender|receipt|invoice|table|date|time|thank|server|cashier|qty|payment|discount|disc|promo|voucher)\b/i

// Last money-looking token on the line, e.g. "9.80", "$1,234.50", "S$ 4,90".
const PRICE = /(?:S?\$\s*)?(\d{1,3}(?:,\d{3})+|\d{1,6})[.,](\d{2})\s*(?:SGD)?\s*[A-Za-z]?\s*$/

const LEADING_QTY = /^(\d{1,2})\s*[xX*]?\s+(?=\S)/
const TRAILING_QTY = /\s+(\d{1,2})\s*[xX]\s*$/

const cleanName = (raw: string): string =>
  raw
    .replace(/[.·_\-–—=*#|]{2,}/g, ' ')
    .replace(/[^\p{L}\p{N}\s&'()/+.,%-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,\-/+]+|[\s.,\-/+]+$/g, '')

export const parseReceiptText = (text: string): ParsedItem[] => {
  const merged = new Map<string, ParsedItem>()

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || NON_ITEM.test(line)) continue

    const priceMatch = PRICE.exec(line)
    if (!priceMatch) continue

    const lineTotal = new BigNumber(`${priceMatch[1].replace(/,/g, '')}.${priceMatch[2]}`)
    if (!lineTotal.isGreaterThan(0)) continue

    let rest = line.slice(0, priceMatch.index)
    let quantity = 1
    const leading = LEADING_QTY.exec(rest)
    const trailing = TRAILING_QTY.exec(rest)
    if (leading) {
      quantity = Number.parseInt(leading[1])
      rest = rest.slice(leading[0].length)
    } else if (trailing) {
      quantity = Number.parseInt(trailing[1])
      rest = rest.slice(0, trailing.index)
    }

    const name = cleanName(rest)
    if (name.length < 2 || !/\p{L}/u.test(name)) continue

    mergeItem(merged, lineItem(name, lineTotal, quantity))
  }

  return [...merged.values()]
}
