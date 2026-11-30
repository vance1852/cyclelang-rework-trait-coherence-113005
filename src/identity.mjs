import { createHash } from 'node:crypto';

/**
 * 规范化 JSON：对象键排序、数组保序。
 * 所有内容身份（实例 id、产物 id、目录指纹、回执 id）都基于它，
 * 保证同输入必得同 id，且与键的书写顺序无关。
 */
export function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canon(value[key]);
    return out;
  }
  return value;
}

export function canonJson(value) {
  return JSON.stringify(canon(value));
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 内容指纹：取规范化内容的 SHA-256 前 len 位十六进制。 */
export function hashOf(value, len = 16) {
  return sha256(canonJson(value)).slice(0, len);
}
