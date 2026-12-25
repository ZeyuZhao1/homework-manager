import assert from 'node:assert/strict'
import test from 'node:test'
import { moveListFocus, rememberListPosition } from '../src/listNavigation.ts'

test('the selected row stays at the same offset when a table becomes a split list and back', () => {
  const pane = { top: 82, scrollTop: 473, getBoundingClientRect() { return this } }
  const row = {
    isConnected: true,
    contentTop: 906,
    closest: () => pane,
    getClientRects: () => [{}],
    getBoundingClientRect() { return { top: pane.top + this.contentTop - pane.scrollTop } },
    scrollIntoView(options) { assert.equal(options.block, 'nearest') },
  }
  const restore = rememberListPosition({ closest: () => row })
  const before = row.getBoundingClientRect().top
  row.contentTop = 1093
  pane.scrollTop = 361
  restore()
  assert.equal(row.getBoundingClientRect().top, before)
  row.contentTop = 906
  restore()
  assert.equal(pane.scrollTop, 473)
})

test('a hidden list restores its position on return and ignores a removed opener', () => {
  const pane = { scrollTop: 900, getBoundingClientRect: () => ({ top: 70 }) }
  let visible = true
  let revealed = 0
  const row = {
    isConnected: true,
    closest: () => pane,
    getClientRects: () => visible ? [{}] : [],
    getBoundingClientRect: () => ({ top: 1060 - pane.scrollTop }),
    scrollIntoView: () => { revealed++ },
  }
  const restore = rememberListPosition({ closest: () => row })
  visible = false
  pane.scrollTop = 0
  restore()
  assert.equal(pane.scrollTop, 0)
  visible = true
  restore()
  assert.equal(pane.scrollTop, 900)
  row.isConnected = false
  pane.scrollTop = 20
  restore()
  assert.equal(pane.scrollTop, 20)
  assert.equal(revealed, 1)
  assert.equal(rememberListPosition(null), null)
})

function list() {
  let focused = 1
  const items = [0, 1, 2].map(index => ({
    closest: selector => selector === '.list' ? { querySelectorAll: () => items } : null,
    focus: () => { focused = index },
  }))
  return (key, overrides = {}) => {
    let handled = false
    moveListFocus({
      key, currentTarget: items[focused], nativeEvent: {},
      preventDefault: () => { handled = true }, ...overrides,
    }, '.list', 'button')
    return { focused, handled }
  }
}

test('list arrows stop at the edges and Home/End stay within the current list', () => {
  const press = list()
  assert.deepEqual(press('ArrowDown'), { focused: 2, handled: true })
  assert.equal(press('ArrowDown').focused, 2)
  assert.equal(press('Home').focused, 0)
  assert.equal(press('ArrowUp').focused, 0)
  assert.equal(press('End').focused, 2)
  assert.equal(press('ArrowUp').focused, 1)
})

test('list navigation leaves IME, shortcuts, activation and dialog keys alone', () => {
  const press = list()
  const untouched = { focused: 1, handled: false }
  for (const key of ['Enter', ' ', 'Escape', 'Tab', 'ArrowRight']) assert.deepEqual(press(key), untouched)
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'defaultPrevented']) {
    assert.deepEqual(press('Home', { [modifier]: true }), untouched)
  }
  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    assert.deepEqual(press('ArrowDown', { nativeEvent }), untouched)
  }
})
