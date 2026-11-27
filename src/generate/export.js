// CSV / JSON exports of the unified schema.
import { FIELD_NAMES } from '../schema.js';

function cell(v) {
  if (v === null || v === undefined) return '';
  const s = Array.isArray(v) ? v.join(' | ') : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(records, fields = FIELD_NAMES) {
  const lines = [fields.join(',')];
  for (const r of records) lines.push(fields.map((f) => cell(r[f])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n'; // BOM so Excel reads UTF-8 accents correctly
}

export function toJson(records) {
  return JSON.stringify(records, null, 2);
}
