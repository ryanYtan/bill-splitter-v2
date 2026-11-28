import BigNumber from 'bignumber.js'
import { describe, expect, it } from 'vitest'
import type { BillData } from '../bill/types'
import { describeBill, previewPage } from './preview'

const tax = (percentage: number, enable = true) => ({ enable, percentage: new BigNumber(percentage) })
const item = (id: string, price: string, quantity = 1) => ({ id, name: id, pricePerUnit: new BigNumber(price), quantity: new BigNumber(quantity) })
const user = (id: string) => ({ id, name: id })

const bill = (overrides: Partial<BillData> = {}): BillData => ({
  users: [user('Alice'), user('Bob'), user('Carol')],
  items: [item('a', '30.00'), item('b', '15.00')],
  payer: 'Alice',
  serviceTax: tax(10),
  gstTax: tax(9),
  discount: new BigNumber(0),
  userItems: [
    { userId: 'Alice', itemId: 'a' },
    { userId: 'Bob', itemId: 'a' },
    { userId: 'Carol', itemId: 'b' },
  ],
  ...overrides,
})

describe('describeBill', () => {
  it('names the payer and what everyone else owes them', () => {
    expect(describeBill(bill())).toEqual({
      title: '🧾 $53.96 bill, split 3 ways',
      description: ['Paid by Alice', 'Bob owes $17.99', 'Carol owes $17.99', '2 items · 10% service charge · 9% GST'].join('\n'),
    })
  })

  it('lists everyone’s share when nobody has paid yet, and mentions a discount and disabled taxes', () => {
    const { description } = describeBill(bill({ payer: undefined, gstTax: tax(9, false), discount: new BigNumber(5) }))
    expect(description).toBe(['Alice: $14.67', 'Bob: $14.67', 'Carol: $14.67', '2 items · 10% service charge · $5.00 off'].join('\n'))
  })

  it('says how much is not split yet', () => {
    const { description } = describeBill(bill({ userItems: [{ userId: 'Bob', itemId: 'a' }] }))
    expect(description).toBe(['Paid by Alice', 'Bob owes $35.98', '$17.98 not split yet', '2 items · 10% service charge · 9% GST'].join('\n'))
  })

  it('sums up a long list of people', () => {
    const users = Array.from({ length: 11 }, (_, i) => user(`P${i}`))
    const { title, description } = describeBill(bill({ users, payer: 'P0', userItems: users.flatMap(u => ['a', 'b'].map(itemId => ({ userId: u.id, itemId }))) }))
    expect(title).toBe('🧾 $53.96 bill, split 11 ways')
    expect(description.split('\n').slice(-2)).toEqual(['and 2 more people', '2 items · 10% service charge · 9% GST'])
  })

  it('copes with a bill nobody is on', () => {
    expect(describeBill(bill({ users: [], payer: undefined, userItems: [] })).title).toBe('🧾 $53.96 bill')
  })
})

describe('previewPage', () => {
  it('escapes names, which come from the link', () => {
    const page = previewPage({ title: '🧾 <b>"x"</b>', description: 'A & B\nC' }, 'https://example.com/?s=abc&x=1')
    expect(page).toContain('<meta property="og:title" content="🧾 &#60;b&#62;&#34;x&#34;&#60;/b&#62;">')
    expect(page).toContain('<meta property="og:description" content="A &#38; B&#10;C">')
    expect(page).toContain('<meta property="og:url" content="https://example.com/?s=abc&#38;x=1">')
    expect(page).not.toContain('<b>')
  })
})
