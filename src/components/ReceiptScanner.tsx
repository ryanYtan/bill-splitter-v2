import { Alert, Button, LinearProgress, Stack, Typography } from '@mui/material'
import DocumentScannerOutlinedIcon from '@mui/icons-material/DocumentScannerOutlined'
import { useRef, useState } from 'react'
import { BillData, BillMethods, NewItem, TaxKind, TaxSetting } from '../hooks/use-bill'
import { parseReceiptText } from '../ocr/parse-receipt'
import { ClaudeReceipt, readReceiptWithClaude, ReceiptCharges, ReceiptReadError } from '../ocr/claude-receipt'
import { formatMoney } from '../bill/money'
import BigNumber from 'bignumber.js'
import { MAX_ITEMS, MAX_TEXT_LENGTH } from '../bill/limits'
import { validateItemFields } from '../bill/validate'
import SectionDialog from './SectionDialog'
import Toast from './Toast'

type Status = { kind: 'idle' } | { kind: 'scanning'; label: string; progress: number } | { kind: 'error'; message: string }

type TaxChange = { kind: TaxKind; before: TaxSetting; after: TaxSetting }

type Added = { ids: string[]; discountBefore?: BigNumber; discount?: BigNumber; taxes?: TaxChange[]; mismatchedTotal?: BigNumber }

const TAX_NAMES: Record<TaxKind, string> = { serviceTax: 'service charge', gstTax: 'GST' }

/** How the bill's taxes change to match the receipt's charges: off for a charge it doesn't add, else its rate. */
const taxChanges = (data: BillData, charges: ReceiptCharges): TaxChange[] =>
  (['serviceTax', 'gstTax'] as const).flatMap(kind => {
    const before = data[kind]
    const after = charges[kind].isZero() ? { ...before, enable: false } : { enable: true, percentage: charges[kind] }
    return after.enable === before.enable && after.percentage.isEqualTo(before.percentage) ? [] : [{ kind, before, after }]
  })

const describeTax = ({ kind, after }: TaxChange) => (after.enable ? `${after.percentage.toFixed()}% ${TAX_NAMES[kind]}` : `no ${TAX_NAMES[kind]}`)

/** Reads the receipt on this device with tesseract.js, the fallback when Claude can't be reached. */
const readOnDevice = async (file: File, onProgress: (label: string, progress: number) => void): Promise<NewItem[]> => {
  // Loaded on demand: the OCR engine and language data are several MB.
  const { createWorker } = await import('tesseract.js')
  const worker = await createWorker('eng', 1, { logger: m => onProgress(m.status, m.progress) })
  try {
    return parseReceiptText((await worker.recognize(file)).data.text)
  } finally {
    await worker.terminate()
  }
}

const ReceiptScanner = ({ data, methods }: { data: BillData; methods: BillMethods }) => {
  const inputRef = useRef<HTMLInputElement>(null)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [added, setAdded] = useState<Added>({ ids: [] })

  const scan = async (file: File) => {
    // Keep within what a share link can carry, otherwise the sender's own link would be rejected.
    const room = Math.max(0, MAX_ITEMS - data.items.length)
    if (room === 0) {
      setStatus({ kind: 'error', message: 'This bill already has the maximum number of items.' })
      return
    }
    setStatus({ kind: 'scanning', label: 'Reading the receipt', progress: 0 })
    let found: NewItem[]
    let read: ClaudeReceipt | undefined
    try {
      try {
        read = await readReceiptWithClaude(file)
        found = read.items
      } catch (e) {
        if (!(e instanceof ReceiptReadError && e.fallback)) throw e
        setStatus({ kind: 'scanning', label: 'Reading the receipt on this device instead', progress: 0 })
        found = await readOnDevice(file, (label, progress) => setStatus({ kind: 'scanning', label: `On this device: ${label}`, progress }))
      }
    } catch {
      setStatus({ kind: 'error', message: 'Could not scan the receipt. Check your connection and try again.' })
      return
    }

    const items = found
      .map(item => ({ ...item, name: item.name.slice(0, MAX_TEXT_LENGTH) }))
      .filter(item => !validateItemFields(item))
      .slice(0, room)
    if (items.length === 0) {
      setStatus({ kind: 'error', message: 'No items were found on that receipt. Try a clearer, well-lit, straight-on photo.' })
      return
    }
    const ids = items.map(item => methods.addItem(item))
    // A discount on the receipt fills in the bill's, unless one was already entered
    const discount = read?.discount ?? new BigNumber(0)
    const takeDiscount = discount.isGreaterThan(0) && data.discount.isZero()
    if (takeDiscount) {
      methods.setDiscount(discount)
    }
    // The receipt's charges set the bill's taxes when it is the bill's first receipt; a later one may be from elsewhere
    const taxes = read?.charges && data.items.length === 0 ? taxChanges(data, read.charges) : []
    taxes.forEach(change => methods.setTax(change.kind, change.after))
    setAdded({ ids, ...(takeDiscount && { discountBefore: data.discount, discount }), taxes, mismatchedTotal: read?.mismatchedTotal })
    setStatus({ kind: 'idle' })
  }

  const undo = () => {
    added.ids.forEach(id => methods.removeItem(id))
    if (added.discountBefore) {
      methods.setDiscount(added.discountBefore)
    }
    added.taxes?.forEach(change => methods.setTax(change.kind, change.before))
    setAdded({ ids: [] })
  }

  const addedMessage = [
    `Added ${added.ids.length} item${added.ids.length === 1 ? '' : 's'}${added.discount ? ` and a ${formatMoney(added.discount)} discount` : ''} from the receipt`,
    added.taxes?.length ? `, with ${added.taxes.map(describeTax).join(' and ')}` : '',
    added.mismatchedTotal ? `. They don’t come to its total of ${formatMoney(added.mismatchedTotal)}, so check them` : '',
  ].join('')

  return (
    <>
      <input
        ref={inputRef}
        type='file'
        accept='image/*'
        capture='environment'
        hidden
        onChange={e => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void scan(file)
        }}
      />
      <Button size='small' startIcon={<DocumentScannerOutlinedIcon />} onClick={() => inputRef.current?.click()} disabled={status.kind === 'scanning'}>
        Scan receipt
      </Button>
      <SectionDialog
        open={status.kind !== 'idle'}
        title={status.kind === 'error' ? 'Couldn’t scan the receipt' : 'Scanning receipt'}
        onClose={status.kind === 'error' ? () => setStatus({ kind: 'idle' }) : undefined}
        actions={
          status.kind === 'error' && (
            <Button variant='outlined' onClick={() => setStatus({ kind: 'idle' })}>
              Close
            </Button>
          )
        }
      >
        {status.kind === 'scanning' && (
          <Stack spacing={1}>
            <Typography variant='body2' color='textSecondary' sx={{ '&::first-letter': { textTransform: 'uppercase' } }}>
              {status.label}
            </Typography>
            <LinearProgress variant={status.progress > 0 ? 'determinate' : 'indeterminate'} value={status.progress * 100} />
          </Stack>
        )}
        {status.kind === 'error' && <Alert severity='error'>{status.message}</Alert>}
      </SectionDialog>
      <Toast
        open={added.ids.length > 0}
        autoHideDuration={10000}
        onClose={(_, reason) => reason !== 'clickaway' && setAdded({ ids: [] })}
        action={
          <Button color='inherit' size='small' onClick={undo}>
            Undo
          </Button>
        }
      >
        {addedMessage}
      </Toast>
    </>
  )
}

export default ReceiptScanner
