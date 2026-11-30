import { describe, expect, it } from 'vitest'
import { parseClaudeReceipt } from './claude-receipt'

const parse = (body: unknown) => {
  const { items, discount } = parseClaudeReceipt(body)
  return { items: items.map(item => [item.name, item.pricePerUnit.toFixed(2), item.quantity.toNumber()]), discount: discount.toFixed(2) }
}

describe('parseClaudeReceipt', () => {
  it('reads items as line totals, split per unit when that comes to whole cents', () => {
    const body = {
      items: [
        { name: 'Cereal Prawn (M)', quantity: 1, lineTotal: '24.00' },
        { name: 'White Rice', quantity: 2, lineTotal: '2.40' },
        { name: 'Kopi', quantity: 3, lineTotal: '10.00' },
      ],
      discount: '4.50',
    }
    expect(parse(body)).toEqual({
      items: [
        ['Cereal Prawn (M)', '24.00', 1],
        ['White Rice', '1.20', 2],
        ['Kopi', '10.00', 1],
      ],
      discount: '4.50',
    })
  })

  it('merges repeated items and tidies names', () => {
    const body = {
      items: [
        { name: ' Teh  Peng ', quantity: 1, lineTotal: '1.80' },
        { name: 'teh peng', quantity: 1, lineTotal: '1.80' },
      ],
      discount: '0',
    }
    expect(parse(body).items).toEqual([['Teh Peng', '1.80', 2]])
  })

  it('drops malformed entries and amounts', () => {
    const body = {
      items: [
        { name: '', quantity: 1, lineTotal: '3.00' },
        { name: 'Free water', quantity: 1, lineTotal: '0.00' },
        { name: 'Negative', quantity: 1, lineTotal: '-2.00' },
        { name: 'Words', quantity: 1, lineTotal: 'twelve' },
        { name: 'Bad quantity', quantity: 0, lineTotal: '5.00' },
        'not an item',
      ],
      discount: '-1',
    }
    expect(parse(body)).toEqual({ items: [['Bad quantity', '5.00', 1]], discount: '0.00' })
  })

  it('reads the charges, and the total only when the items don’t come to it', () => {
    const items = [{ name: 'Mee Siam', quantity: 1, lineTotal: '6.50' }]
    const added = parseClaudeReceipt({ items, discount: '0', total: '7.80', serviceCharge: 10, gst: 9, addsUp: true })
    expect([added.charges?.serviceTax.toNumber(), added.charges?.gstTax.toNumber(), added.mismatchedTotal]).toEqual([10, 9, undefined])
    const included = parseClaudeReceipt({ items, discount: '0', total: '6.50', serviceCharge: 0, gst: 0, addsUp: true })
    expect([included.charges?.serviceTax.toNumber(), included.charges?.gstTax.toNumber()]).toEqual([0, 0])
    const mismatched = parseClaudeReceipt({ items, discount: '0', total: '40.00', addsUp: false })
    expect([mismatched.charges, mismatched.mismatchedTotal?.toFixed(2)]).toEqual([undefined, '40.00'])
    expect(parseClaudeReceipt({ items, discount: '0', total: '6.50', serviceCharge: 150, gst: 9, addsUp: true }).charges).toBeUndefined()
  })

  it('copes with a body that is not an answer at all', () => {
    expect(parse(undefined)).toEqual({ items: [], discount: '0.00' })
    expect(parse({ items: 'nope' })).toEqual({ items: [], discount: '0.00' })
  })
})
