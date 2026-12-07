import assert from 'node:assert/strict'
import test from 'node:test'
import { isLikelyImilePermissionDenied, isRetryableBusyFailure } from './shared'

test('isLikelyImilePermissionDenied: HTTP 401 算没有权限', () => {
  assert.equal(isLikelyImilePermissionDenied({ status: 401, message: '到件扫描导出 HTTP 错误' }), true)
})

test('isLikelyImilePermissionDenied: 业务失败文案里带 unauthorized/无权限 也算没有权限', () => {
  assert.equal(isLikelyImilePermissionDenied({ status: 200, message: '到件扫描导出业务失败：unauthorized data access' }), true)
  assert.equal(isLikelyImilePermissionDenied({ status: 200, message: '到件扫描导出业务失败：当前账号没有权限' }), true)
})

test('isLikelyImilePermissionDenied: 其它错误（如系统繁忙）不算没有权限', () => {
  assert.equal(isLikelyImilePermissionDenied({ status: 502, message: '到件扫描导出重试耗尽' }), false)
})

test('isRetryableBusyFailure: 异步导出任务"同一账号同时只能跑一个"的限制，跟系统繁忙一样可重试', () => {
  assert.equal(isRetryableBusyFailure({ code: '', message: 'There is a task in progress, please wait a moment' }), true)
  assert.equal(isRetryableBusyFailure({ code: '44882', message: '' }), true)
  assert.equal(isRetryableBusyFailure({ code: '', message: '系统繁忙，请稍后重试' }), true)
})

test('isRetryableBusyFailure: 权限类失败不该被当成可重试的繁忙', () => {
  assert.equal(isRetryableBusyFailure({ code: '22190', message: 'unauthorized data access' }), false)
})
