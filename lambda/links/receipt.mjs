// Reads the items, discount and charges off a receipt photo with Claude on Amazon Bedrock. The app shrinks the photo before sending it
// and treats what comes back as untrusted input (it validates every item as it would a typed one).
import { AnthropicBedrock, AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk'
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb'

// Which Claude on Bedrock reads receipts, all set on the function (see CLAUDE.md). RECEIPT_API is 'mantle' for the
// newer Claude endpoint (bedrock-mantle, model ids like 'anthropic.claude-opus-5-5') or 'runtime' for bedrock-runtime
// (ids like 'global.anthropic.claude-sonnet-4-6'). RECEIPT_REGION is the region to call, the function's own if unset.
const API = process.env.RECEIPT_API ?? 'runtime'
const MODEL = process.env.RECEIPT_MODEL ?? 'global.anthropic.claude-sonnet-4-6'
const REGION = process.env.RECEIPT_REGION || undefined
// Optional: 'low' and so on, for models that take an effort level
const EFFORT = process.env.RECEIPT_EFFORT || undefined
// 'off' for models without structured outputs; the answer is then only asked for as JSON (and checked either way)
const JSON_SCHEMA = process.env.RECEIPT_JSON_SCHEMA !== 'off'
// Bounds what anyone can spend through this public endpoint; the counter lives in the links table
const DAILY_LIMIT = Number(process.env.RECEIPT_DAILY_LIMIT ?? 100)
const TABLE_NAME = process.env.TABLE_NAME
// The app sends a JPEG of at most 1568 px on the long edge, normally a few hundred KB
const MAX_IMAGE_BYTES = 3 * 1024 * 1024
const MAX_ITEMS = 100
const MAX_NAME_LENGTH = 100
const MAX_QUANTITY = 99
const AMOUNT = /^\d{1,9}(\.\d{1,2})?$/

// apiKey null: sign with the function's role rather than look for a Bedrock bearer token. One retry, and a timeout
// that leaves room inside CloudFront's 30 s origin timeout.
const clientOptions = { awsRegion: REGION, apiKey: null, maxRetries: 1, timeout: 25_000 }
const claude = API === 'mantle' ? new AnthropicBedrockMantle(clientOptions) : new AnthropicBedrock(clientOptions)
const db = new DynamoDBClient({})

const SYSTEM_PROMPT = `You read photos of receipts, mostly from restaurants and shops in Singapore, so that the bill can be split between the people who shared it. Receipts are laid out in many ways and can be confusing, so before answering, work out how the amounts on the receipt add up to its total.

First, in working, write out your reading of the receipt, briefly:
1. Every line with an amount, top to bottom, with the amount exactly as printed. Amounts usually sit in a column on the right and the photo may be tilted, so match each amount to the line it is level with. Lines under an item (an add-on, a size, a request such as "less sweet") belong to that item's order: one with an amount of its own is an item of its own, and one without an amount costs nothing. When an amount could belong to either of two neighbouring lines, give it to the one that is an item in its own right (it starts with a quantity, or is not indented) rather than to a note under another item: an item with no amount is much less likely than a note with none.
2. Which lines are things bought, and which are subtotal, discounts, service charge, tax, rounding, total, payment and change.
3. The sum: add up the things bought, take off the discounts, add the service charge and tax if they are added on top, add any rounding, and compare with the printed total (and subtotal, if there is one). Receipts differ here. There may be no subtotal, with service charge and GST printed below the items and already counted in the total. Or the prices may already include GST (and sometimes service charge), with a line such as "GST 9%" or "incl. GST" that only says how much of the total it is and is not added again. Let the sum tell you which it is.
4. If the sum does not come to the total within a few cents, look again for a misread digit, a missed or doubled line, a quantity mistaken for part of an amount, or an amount matched to the wrong line, and correct your reading. If it still does not add up, say so and give your best reading.

Then fill in the rest:
- items: one entry per thing bought. name: as printed, tidied into normal capitalisation (expand an abbreviation only when you are sure what it means). quantity: the count printed for that line, 1 if there is none. lineTotal: what the whole line costs, quantity included, as a plain number such as "12.80" without a currency symbol. If only a unit price is printed, multiply it by the quantity; your sum shows which it is.
- discount: the sum of any discounts or promotions, for the whole bill or for single items, as a positive number such as "5.00", or "0" if there are none. Do not take discounts off the item lines.
- serviceCharge: the service charge rate printed on the receipt, as a percentage such as 10 (worked out from its amount if no rate is printed), whether it is added on top or already in the prices; 0 if the receipt has none.
- gst: the same for GST or any other sales tax, such as 9.
- total: the total to pay as printed, such as "124.90", or "0" if none can be read.
- If the image is not a receipt, or no item lines can be read, return no items, "0" for discount and total, and 0 for the rates.

Answer with only a JSON object of the form {"working": "...", "items": [{"name": "...", "quantity": 1, "lineTotal": "0.00"}], "discount": "0", "serviceCharge": 0, "gst": 0, "total": "0"}.`

// working comes first so that the sum is worked out before the answer; it is thrown away
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['working', 'items', 'discount', 'serviceCharge', 'gst', 'total'],
  properties: {
    working: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'quantity', 'lineTotal'],
        properties: {
          name: { type: 'string' },
          quantity: { type: 'integer' },
          lineTotal: { type: 'string' },
        },
      },
    },
    discount: { type: 'string' },
    serviceCharge: { type: 'number' },
    gst: { type: 'number' },
    total: { type: 'string' },
  },
}

const respond = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
})

/** The image type from the file's first bytes, so a mislabelled upload can't be passed off as an image. */
const imageType = bytes => {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.subarray(0, 4).toString('hex') === '89504e47') return 'image/png'
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return undefined
}

/** Counts today's scan, or returns false once the day's limit is reached. */
const takeDailyScan = async () => {
  const day = new Date().toISOString().slice(0, 10)
  try {
    await db.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        // '#' can't occur in a link id, so this row never clashes with a short link
        Key: { id: { S: `receipt-scans#${day}` } },
        UpdateExpression: 'ADD scans :one SET expiresAt = if_not_exists(expiresAt, :expires)',
        ConditionExpression: 'attribute_not_exists(scans) OR scans < :limit',
        ExpressionAttributeValues: { ':one': { N: '1' }, ':limit': { N: String(DAILY_LIMIT) }, ':expires': { N: String(Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60) } },
      })
    )
    return true
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return false
    throw e
  }
}

/** A charge's rate as a percentage with at most 2 decimals, or 0 when it isn't one. */
const rate = value => (typeof value === 'number' && value > 0 && value <= 100 ? Math.round(value * 100) / 100 : 0)
const cents = amount => Math.round(Number(amount) * 100)
// Rounded up to the cent, as the app does (src/bill/calc.ts); the small step keeps float error from rounding up a whole cent
const chargeCents = (base, percentage) => Math.ceil((base * percentage) / 100 - 1e-6)
// A receipt may round its total to 5 cents, and may round its charges differently from the app
const TOTAL_SLACK = 6

/**
 * Which of the receipt's charges are added on top of the item prices, rather than already in them: the combination that,
 * worked out as the app does, comes to the printed total. Undefined when none does.
 */
const chargesOnTop = (items, discount, rates, total) => {
  const subtotal = items.reduce((sum, item) => sum + cents(item.lineTotal), 0)
  const base = subtotal - Math.min(cents(discount), subtotal)
  let best
  for (const serviceCharge of new Set([0, rates.serviceCharge])) {
    for (const gst of new Set([0, rates.gst])) {
      const service = chargeCents(base, serviceCharge)
      const off = Math.abs(base + service + chargeCents(base + service, gst) - cents(total))
      if (off <= TOTAL_SLACK && (!best || off < best.off)) {
        best = { serviceCharge, gst, off }
      }
    }
  }
  return best && { serviceCharge: best.serviceCharge, gst: best.gst }
}

/**
 * Keeps the well-formed items from Claude's answer, within the share format's limits, and works out the charges from
 * the printed total. serviceCharge and gst (0 for none) are left out when the items don't come to that total; addsUp
 * says whether they do.
 */
export const cleanResult = result => {
  const items = (Array.isArray(result?.items) ? result.items : [])
    .map(item => ({
      name: typeof item?.name === 'string' ? item.name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) : '',
      quantity: Number.isInteger(item?.quantity) && item.quantity >= 1 && item.quantity <= MAX_QUANTITY ? item.quantity : 1,
      lineTotal: typeof item?.lineTotal === 'string' ? item.lineTotal.trim() : '',
    }))
    .filter(item => item.name && AMOUNT.test(item.lineTotal) && Number(item.lineTotal) > 0)
    .slice(0, MAX_ITEMS)
  const amount = value => (typeof value === 'string' && AMOUNT.test(value.trim()) ? value.trim() : '0')
  const discount = amount(result?.discount)
  const total = amount(result?.total)
  if (items.length === 0 || Number(total) === 0) {
    return { items, discount, addsUp: false }
  }
  const charges = chargesOnTop(items, discount, { serviceCharge: rate(result?.serviceCharge), gst: rate(result?.gst) }, total)
  return { items, discount, total, ...charges, addsUp: Boolean(charges) }
}

// A second look, when the first reading doesn't come to the printed total, must end inside CloudFront's 30 s origin
// timeout, and is only worth starting with a reasonable time left
const SECOND_LOOK_DEADLINE_MS = 25_000
const SECOND_LOOK_MIN_MS = 10_000

/** One call to Claude, logged without any image or item text: just what it cost and how long it took. */
const ask = async (messages, attempt, options) => {
  const started = Date.now()
  const message = await claude.messages.create(
    {
      model: MODEL,
      max_tokens: 8000,
      system: SYSTEM_PROMPT,
      ...(EFFORT || JSON_SCHEMA ? { output_config: { ...(EFFORT && { effort: EFFORT }), ...(JSON_SCHEMA && { format: { type: 'json_schema', schema: SCHEMA } }) } } : {}),
      messages,
    },
    options
  )
  console.log(JSON.stringify({ receipt: { model: MODEL, attempt, ms: Date.now() - started, stop: message.stop_reason, usage: message.usage } }))
  return message
}

/** Claude's answer as an object, or undefined when it was cut short or is not JSON. */
const answerOf = message => {
  if (message.stop_reason !== 'end_turn') {
    return undefined
  }
  const text = message.content.find(block => block.type === 'text')?.text
  try {
    // Without structured outputs the JSON may come wrapped in a code fence
    return JSON.parse((text ?? '').replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''))
  } catch {
    return undefined
  }
}

/** Tells Claude its reading doesn't come to the printed total, with the numbers, so it can look again. */
const mismatchNote = result => {
  const sum = (result.items.reduce((total, item) => total + cents(item.lineTotal), 0) / 100).toFixed(2)
  const discount = Number(result.discount) > 0 ? `, less a discount of ${result.discount}` : ''
  return `Your items come to ${sum}${discount}. With the service charge and tax you read, whether added on top or already in the prices, that does not come to the printed total of ${result.total}. Look at the receipt again line by line for a missed or doubled line, a misread digit, a quantity read as part of an amount, or an amount matched to the wrong line, and answer again.`
}

export const readReceipt = async event => {
  const bytes = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'binary')
  if (bytes.length > MAX_IMAGE_BYTES) {
    return respond(413, { error: 'Photo is too large' })
  }
  const mediaType = imageType(bytes)
  if (!mediaType) {
    return respond(415, { error: 'Not a JPEG, PNG or WebP image' })
  }
  if (!(await takeDailyScan())) {
    return respond(429, { error: 'Receipt reading is busy today' })
  }

  const started = Date.now()
  const request = [
    {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } },
        { type: 'text', text: 'List the items on this receipt.' },
      ],
    },
  ]
  const first = await ask(request, 1)
  const answer = answerOf(first)
  if (answer === undefined) {
    return respond(502, { error: 'Could not read the receipt' })
  }
  let result = cleanResult(answer)

  // When the items don't come to the printed total, one more look with the numbers; kept only if that one adds up
  const timeLeft = SECOND_LOOK_DEADLINE_MS - (Date.now() - started)
  if (!result.addsUp && result.total && timeLeft >= SECOND_LOOK_MIN_MS) {
    try {
      const second = await ask([...request, { role: 'assistant', content: first.content }, { role: 'user', content: mismatchNote(result) }], 2, { timeout: timeLeft, maxRetries: 0 })
      const secondAnswer = answerOf(second)
      const retried = secondAnswer === undefined ? undefined : cleanResult(secondAnswer)
      if (retried?.addsUp) {
        result = retried
      }
    } catch (e) {
      console.log(JSON.stringify({ receipt: { attempt: 2, failed: e?.name } }))
    }
  }
  return respond(200, result)
}
