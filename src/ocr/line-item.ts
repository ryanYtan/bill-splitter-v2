import BigNumber from 'bignumber.js'
import { MAX_ENTRY_QUANTITY } from '../bill/limits'
import type { NewItem } from '../bill/types'

/**
 * An item from a receipt line, whose price is the line total. It is split into a per-unit price only when that comes
 * to whole cents; otherwise it stays one unit at the line total, so the bill total still matches the receipt.
 */
export const lineItem = (name: string, lineTotal: BigNumber, quantity: number): NewItem => {
  if (quantity > 1 && quantity <= MAX_ENTRY_QUANTITY) {
    const each = lineTotal.dividedBy(quantity)
    if (each.decimalPlaces()! <= 2 && each.isGreaterThan(0)) {
      return { name, pricePerUnit: each, quantity: new BigNumber(quantity) }
    }
  }
  return { name, pricePerUnit: lineTotal, quantity: new BigNumber(1) }
}

/** Adds an item to a list being built, folding it into an earlier one with the same name and unit price. */
export const mergeItem = (merged: Map<string, NewItem>, item: NewItem) => {
  const key = `${item.name.toLowerCase()}|${item.pricePerUnit.toFixed(2)}`
  const existing = merged.get(key)
  if (existing) {
    const total = existing.quantity.plus(item.quantity)
    if (total.isLessThanOrEqualTo(MAX_ENTRY_QUANTITY)) {
      existing.quantity = total
      return
    }
  }
  merged.set(existing ? `${key}|${merged.size}` : key, item)
}
