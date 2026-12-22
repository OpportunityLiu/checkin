import assert from 'node:assert/strict'
import test from 'node:test'
import { distribution, sampleSecond } from '../lib/distribution'
import type { SchedulePoint } from '../lib/types'

const noon = 12 * 3600
const point: SchedulePoint = { time: '12:00', sigma: 5, tau: 5, before: 10, after: 20 }
const total = (weights: Float64Array) => weights.reduce((sum, w) => sum + w, 0)

test('没有波动、零宽截断和无可用延迟时都退化为固定时刻', () => {
  for (const patch of [
    { sigma: 0, tau: 0 },
    { before: 0, after: 0 },
    { sigma: 0, after: 0 },
  ]) {
    const p = { ...point, ...patch }
    assert.deepEqual(distribution(p), { start: noon, weights: Float64Array.of(1) })
    assert.equal(
      sampleSecond(p, () => assert.fail('固定时刻不需要抽样')),
      noon,
    )
  }
})

test('单独启用正态时曲线对称，单独启用指数时没有提前量', () => {
  const normal = distribution({ ...point, tau: 0 })
  assert.equal(normal.start, noon - 600)
  assert.equal(normal.weights.length, 1801)
  const w = normal.weights
  assert.equal(w[300], w[900])
  assert.ok(Math.abs(w[300] / w[600] - Math.exp(-0.5)) < 1e-12)
  const delayed = distribution({ ...point, sigma: 0 })
  assert.equal(delayed.start, noon)
  assert.ok(Math.abs(delayed.weights[300] / delayed.weights[0] - Math.exp(-1)) < 1e-12)
})

test('宽范围下正态与指数相加，均值为基准加 τ，方差为 σ² + τ²', () => {
  const { start, weights } = distribution({ ...point, before: 60, after: 240 })
  const mean = weights.reduce((sum, w, i) => sum + w * (start + i - noon), 0)
  const variance = weights.reduce((sum, w, i) => sum + w * (start + i - noon - mean) ** 2, 0)
  assert.ok(Math.abs(mean - 300) < 0.01)
  assert.ok(Math.abs(variance - 2 * 300 ** 2) < 1)
})

test('截断保留区间内的相对概率，不将尾部概率堆积在边界', () => {
  const wide = distribution(point)
  const narrow = distribution({ ...point, before: 1, after: 2 })
  const offset = narrow.start - wide.start
  const selected = wide.weights.slice(offset, offset + narrow.weights.length)
  const sum = total(selected)
  assert.ok(narrow.weights.every((w, i) => Math.abs(w - selected[i] / sum) < 1e-10))
})

test('曲线中每一秒对应的累计概率区间均能抽到该秒', () => {
  const p = { ...point, before: 1, after: 1 }
  const { start, weights } = distribution(p)
  let cumulative = 0
  for (const [i, w] of weights.entries()) {
    assert.equal(
      sampleSecond(p, () => cumulative + w / 2),
      start + i,
    )
    cumulative += w
  }
  assert.equal(
    sampleSecond(p, () => 0),
    noon - 60,
  )
  assert.equal(
    sampleSecond(p, () => 1 - Number.EPSILON),
    noon + 60,
  )
})

test('午夜两端按北京时间当日截断，极端参数保持有限且归一', () => {
  for (const time of ['00:00', '23:59']) {
    for (const [sigma, tau] of [
      [1, 1439],
      [1439, 1],
      [1439, 1439],
      [1, 1],
    ]) {
      const p = { time, sigma, tau, before: 1439, after: 1439 }
      const { start, weights } = distribution(p)
      assert.equal(start, 0)
      assert.equal(start + weights.length - 1, time === '00:00' ? 86340 : 86399)
      assert.ok(weights.every((w) => w >= 0 && Number.isFinite(w)))
      assert.ok(Math.abs(total(weights) - 1) < 1e-10)
      const sampled = sampleSecond(p, () => 0.99)
      assert.ok(sampled >= 0 && sampled < 86400)
    }
  }
})
