import { describe, it } from 'vitest';
import assert from 'node:assert';
import { validateSchedule } from './validateSchedule.js';

const openWeek = (overrides: { open?: any; close?: any } = {}) =>
  Array.from({ length: 7 }, (_, i) => ({
    day: i + 1,
    open: '09:00',
    close: '18:00',
    ...overrides,
  }));

describe('validateSchedule', () => {
  it('should reject non-array input', () => {
    const result = validateSchedule(null as any);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /must be an array/i);
  });

  it('should reject schedule with less than 7 days', () => {
    const result = validateSchedule([]);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /exactly 7 days/i);
  });

  it('should reject schedule with more than 7 days', () => {
    const schedule = Array.from({ length: 8 }, (_, i) => ({
      day: (i % 7) + 1,
      open: '09:00',
      close: '18:00',
    }));
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /exactly 7 days/i);
  });

  it('should reject invalid day number', () => {
    const schedule = openWeek();
    schedule[0].day = 8;
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /invalid day/i);
  });

  it('should reject non-integer day number', () => {
    const schedule = openWeek();
    schedule[0].day = 1.5;
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /invalid day/i);
  });

  it('should reject null entries in schedule array', () => {
    const schedule = [
      null,
      ...Array.from({ length: 6 }, (_, i) => ({
        day: i + 2,
        open: '09:00',
        close: '18:00',
      })),
    ];
    const result = validateSchedule(schedule as any);
    assert.strictEqual(result.valid, false);
    assert.ok(result.message?.includes('must be an object'));
  });

  it('should reject duplicate days', () => {
    const schedule = [
      { day: 1, open: '09:00', close: '18:00' },
      { day: 1, open: '10:00', close: '17:00' },
      { day: 2, open: '09:00', close: '18:00' },
      { day: 3, open: '09:00', close: '18:00' },
      { day: 4, open: '09:00', close: '18:00' },
      { day: 5, open: '09:00', close: '18:00' },
      { day: 6, open: '09:00', close: '18:00' },
    ];
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /duplicate/i);
  });

  it('should reject missing open time with day context', () => {
    const schedule = [
      { day: 1, open: null, close: '18:00' },
      ...Array.from({ length: 6 }, (_, i) => ({
        day: i + 2,
        open: '09:00',
        close: '18:00',
      })),
    ];
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /close must also be null/i);
    assert.match(result.message || '', /Day 1 \(Monday\)/);
  });

  it('should reject missing close time', () => {
    const schedule = [
      { day: 1, open: '09:00', close: null },
      ...Array.from({ length: 6 }, (_, i) => ({
        day: i + 2,
        open: '09:00',
        close: '18:00',
      })),
    ];
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /open must also be null/i);
  });

  it('should accept closed day (both null)', () => {
    const schedule = [
      { day: 1, open: null, close: null },
      ...Array.from({ length: 6 }, (_, i) => ({
        day: i + 2,
        open: '09:00',
        close: '18:00',
      })),
    ];
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.message, undefined);
  });

  it('should accept undefined as nullish', () => {
    const schedule = [
      { day: 1, open: undefined, close: null },
      ...Array.from({ length: 6 }, (_, i) => ({
        day: i + 2,
        open: '09:00',
        close: '18:00',
      })),
    ];
    const result = validateSchedule(schedule as any);
    assert.strictEqual(result.valid, true);
  });

  it('should reject invalid time format', () => {
    const schedule = openWeek();
    schedule[0].open = '25:00';
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /invalid open time/i);
    assert.match(result.message || '', /HH:MM/);
  });

  it('should reject invalid close format', () => {
    const schedule = openWeek();
    schedule[0].close = '18:60';
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /invalid close time/i);
  });

  it('should reject non-string times', () => {
    const schedule = openWeek();
    (schedule[0] as any).open = 900;
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /invalid open time/i);
  });

  it('should reject open === close', () => {
    const schedule = openWeek({ open: '09:00', close: '09:00' });
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, false);
    assert.match(result.message || '', /must be different/i);
  });

  it('should accept open > close (overnight/cross-midnight)', () => {
    const schedule = openWeek({ open: '22:00', close: '02:00' });
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, true);
  });

  it('should accept a fully valid week with all days', () => {
    const schedule = Array.from({ length: 7 }, (_, i) => ({
      day: i + 1,
      open: '09:00',
      close: '18:00',
    }));
    const result = validateSchedule(schedule);
    assert.strictEqual(result.valid, true);
  });
});
