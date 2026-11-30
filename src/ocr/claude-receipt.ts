import BigNumber from 'bignumber.js'
import type { NewItem } from '../bill/types'
import { lineItem, mergeItem } from './line-item'

// Read by the `lambda/links` function (receipt.mjs), served from the same origin as the app
const RECEIPT_URL = `${import.meta.env.BASE_URL}api/receipt`
// Claude reads images up to about this size on the long edge without scaling them down itself
const MAX_EDGE = 1568
const AMOUNT = /^\d{1,9}(\.\d{1,2})?$/

/** A receipt's charges on top of its item prices, as percentages; zero means it has none (or its prices include it). */
export type ReceiptCharges = { serviceTax: BigNumber; gstTax: BigNumber }

export type ClaudeReceipt = {
  items: NewItem[]
  discount: BigNumber
  // Worked out from the printed total, so only there when the items come to it
  charges?: ReceiptCharges
  // The printed total, when the items don't come to it (a misread or a missed line)
  mismatchedTotal?: BigNumber
}

/** Why Claude couldn't read the receipt. `fallback` is whether reading it on the device is worth a try instead. */
export class ReceiptReadError extends Error {
  constructor(
    message: string,
    readonly fallback: boolean
  ) {
    super(message)
  }
}

/** Turns the function's answer into items. It is untrusted like anything from the network, so anything odd is dropped. */
export const parseClaudeReceipt = (body: unknown): ClaudeReceipt => {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  const merged = new Map<string, NewItem>()
  for (const raw of Array.isArray(record.items) ? record.items : []) {
    const entry = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const name = typeof entry.name === 'string' ? entry.name.replace(/\s+/g, ' ').trim() : ''
    const lineTotal = typeof entry.lineTotal === 'string' && AMOUNT.test(entry.lineTotal) ? new BigNumber(entry.lineTotal) : undefined
    const quantity = typeof entry.quantity === 'number' && Number.isInteger(entry.quantity) && entry.quantity >= 1 ? entry.quantity : 1
    if (name && lineTotal?.isGreaterThan(0)) {
      mergeItem(merged, lineItem(name, lineTotal, quantity))
    }
  }
  const amount = (value: unknown) => (typeof value === 'string' && AMOUNT.test(value) ? new BigNumber(value) : undefined)
  const rate = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? new BigNumber(value).decimalPlaces(2) : undefined)
  const serviceTax = rate(record.serviceCharge)
  const gstTax = rate(record.gst)
  const total = amount(record.total)
  return {
    items: [...merged.values()],
    discount: amount(record.discount) ?? new BigNumber(0),
    charges: serviceTax && gstTax ? { serviceTax, gstTax } : undefined,
    mismatchedTotal: record.addsUp !== true && total?.isGreaterThan(0) ? total : undefined,
  }
}

/** A JPEG of the photo, no larger than Claude needs, so the upload is quick on mobile data. */
const shrink = async (file: File): Promise<Blob> => {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  if (!blob) {
    throw new ReceiptReadError('Could not prepare the photo.', true)
  }
  return blob
}

const sha256Hex = async (data: ArrayBuffer): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Sends the photo to be read by Claude on Amazon Bedrock. Throws ReceiptReadError when that fails. */
export const readReceiptWithClaude = async (file: File): Promise<ClaudeReceipt> => {
  const photo = await (await shrink(file)).arrayBuffer()
  let response: Response
  try {
    response = await fetch(RECEIPT_URL, {
      method: 'POST',
      // CloudFront signs requests to the function, which for a request with a body needs the payload hash from the client
      headers: { 'content-type': 'image/jpeg', 'x-amz-content-sha256': await sha256Hex(photo) },
      body: photo,
    })
  } catch {
    throw new ReceiptReadError('Could not reach the receipt reader.', true)
  }
  if (!response.ok) {
    throw new ReceiptReadError(`The receipt reader failed (${response.status}).`, true)
  }
  return parseClaudeReceipt(await response.json().catch(() => undefined))
}
