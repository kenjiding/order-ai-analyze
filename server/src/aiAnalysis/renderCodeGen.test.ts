import assert from 'node:assert/strict'
import test from 'node:test'
import { scanForLeakedLiterals, validateRenderCodeSyntax } from './renderCodeGen'

test('validateRenderCodeSyntax: 正常的 render 函数通过', () => {
  const code = "function render(container, data) { container.innerHTML = String(data.length) }"
  assert.equal(validateRenderCodeSyntax(code), undefined)
})

test('validateRenderCodeSyntax: 语法错误被拒绝', () => {
  const code = 'function render(container, data) { const x = '
  assert.ok(validateRenderCodeSyntax(code))
})

test('validateRenderCodeSyntax: 没有定义 render 函数被拒绝', () => {
  const code = 'const foo = 1'
  const error = validateRenderCodeSyntax(code)
  assert.ok(error?.includes('render'))
})

test('scanForLeakedLiterals: 代码里出现真实数据的小数、且不在样例里，判定为泄漏', () => {
  const sampleRows = [{ rate: '12.50' }]
  const realRows = [{ rate: '12.50' }, { rate: '87.30' }]
  const code = "function render(container, data) { container.innerHTML = '87.30%' }"
  assert.deepEqual(scanForLeakedLiterals(code, realRows, sampleRows), ['87.30'])
})

test('scanForLeakedLiterals: 出现在样例里的小数不算泄漏（模型看过的例子可以参考结构，不算编造）', () => {
  const sampleRows = [{ rate: '12.50' }]
  const realRows = [{ rate: '12.50' }, { rate: '87.30' }]
  const code = "function render(container, data) { container.innerHTML = '12.50%' }"
  assert.deepEqual(scanForLeakedLiterals(code, realRows, sampleRows), [])
})

test('scanForLeakedLiterals: 普通整数（像素尺寸、轴刻度）不误判', () => {
  const sampleRows = [{ rate: '12.50' }]
  const realRows = [{ rate: '12.50' }, { rate: '87.30' }]
  const code = "function render(container, data) { container.style.height = '100px'; chart.render() }"
  assert.deepEqual(scanForLeakedLiterals(code, realRows, sampleRows), [])
})
