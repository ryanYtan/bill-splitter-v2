// Reads the line items off a receipt photo with Claude on Amazon Bedrock. The app shrinks the photo before sending it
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

const SYSTEM_PROMPT = `You read photos of receipts, mostly from restaurants and shops in Singapore, and list what was bought so that the bill can be split between the people who shared it.

- Give one entry per item line as printed. name: the item's name as printed, tidied into normal capitalisation (expand an abbreviation only when you are sure what it means). quantity: the count printed for that line, 1 if there is none. lineTotal: the amount printed for the whole line, as a plain number such as "12.80", without a currency symbol.
- An add-on or modifier with its own price is an entry of its own. Leave out modifiers with no price.
- Leave out lines that are not things bought: subtotal, service charge, GST or other tax, total, rounding, payment, change, and table, staff, date or order details.
- discount: the sum of any discounts or promotions on the receipt, for the whole bill or for single items, as a positive number such as "5.00", or "0" if there are none. Do not take discounts off the item lines.
- If the image is not a receipt, or no item lines can be read, return no items.

Answer with only a JSON object of the form {"items": [{"name": "...", "quantity": 1, "lineTotal": "0.00"}], "discount": "0"}.`

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'discount'],
  properties: {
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

/** Keeps the well-formed items from Claude's answer, within the share format's limits. */
const cleanResult = result => {
  const items = (Array.isArray(result?.items) ? result.items : [])
    .map(item => ({
      name: typeof item?.name === 'string' ? item.name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) : '',
      quantity: Number.isInteger(item?.quantity) && item.quantity >= 1 && item.quantity <= MAX_QUANTITY ? item.quantity : 1,
      lineTotal: typeof item?.lineTotal === 'string' ? item.lineTotal.trim() : '',
    }))
    .filter(item => item.name && AMOUNT.test(item.lineTotal) && Number(item.lineTotal) > 0)
    .slice(0, MAX_ITEMS)
  const discount = typeof result?.discount === 'string' && AMOUNT.test(result.discount.trim()) ? result.discount.trim() : '0'
  return { items, discount }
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
  const message = await claude.messages.create({
    model: MODEL,
    max_tokens: 8000,
    system: SYSTEM_PROMPT,
    ...(EFFORT || JSON_SCHEMA ? { output_config: { ...(EFFORT && { effort: EFFORT }), ...(JSON_SCHEMA && { format: { type: 'json_schema', schema: SCHEMA } }) } } : {}),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } },
          { type: 'text', text: 'List the items on this receipt.' },
        ],
      },
    ],
  })
  // No image or item text in the logs: just what it cost and how long it took
  console.log(JSON.stringify({ receipt: { model: MODEL, ms: Date.now() - started, stop: message.stop_reason, usage: message.usage, imageBytes: bytes.length } }))

  if (message.stop_reason !== 'end_turn') {
    return respond(502, { error: 'Could not read the receipt' })
  }
  const text = message.content.find(block => block.type === 'text')?.text
  let parsed
  try {
    // Without structured outputs the JSON may come wrapped in a code fence
    parsed = JSON.parse((text ?? '').replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''))
  } catch {
    return respond(502, { error: 'Could not read the receipt' })
  }
  return respond(200, cleanResult(parsed))
}
