import assert from 'node:assert/strict'
import test from 'node:test'
import { moveListFocus } from '../src/listNavigation.ts'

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
