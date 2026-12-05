import assert from 'node:assert/strict'
import test from 'node:test'
import { isLikelyImilePermissionDenied } from './shared'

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
