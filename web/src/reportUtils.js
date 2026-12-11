// 분석 리포트·인수인계 등 여러 화면이 같이 쓰는 작은 도구 모음 (화면 코드 없음)
// ReportsPanel.jsx에 있던 것을 떼어 냈다: ExtraPanels가 이 함수들 때문에 리포트 화면 전체를
// 첫 화면 번들에 끌고 들어오지 않게 해서, 리포트 탭을 열 때만 따로 내려받는다 (React.lazy)

// 스탠드 표기 통일: 'S3', 's3', 3 → '3' (빈 값은 null)
export const standKey = s => (s == null || s === '' ? null : String(s).replace(/^s/i, ''));
// 중앙값 (숫자가 아닌 값은 빼고 계산, 없으면 null)
export const median = arr => {
  const a = arr.filter(v => v != null && Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
// 두 ISO 시각 사이 분. 거꾸로거나 잘못된 값이면 null
export const minutesBetween = (from, to) => {
  const a = Date.parse(from), b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? (b - a) / 60000 : null;
};
// 파일 이름용 시각 문자열 (예: 20261211_1430)
export const stamp = () => {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
};

// 표 → CSV 문자열. columns: [{label, key} 또는 {label, value: row => 값}]
export function toCsv(columns, rows) {
  const esc = v => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map(c => esc(c.label)).join(',')];
  for (const r of rows) lines.push(columns.map(c => esc(typeof c.value === 'function' ? c.value(r) : r[c.key])).join(','));
  return '﻿' + lines.join('\r\n'); // BOM: 엑셀에서 한글이 깨지지 않게
}
// 브라우저에서 파일 내려받기 (임시 URL을 만들고 잠시 뒤 해제)
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
export const downloadCsv = (filename, columns, rows) => downloadBlob(new Blob([toCsv(columns, rows)], {type: 'text/csv;charset=utf-8'}), filename);

// 동시에 limit개까지만 비동기 작업을 돌린다 (서버에 요청을 한꺼번에 몰지 않게).
// 하나가 실패하면 그 자리는 null, 취소(AbortError)면 전체를 멈춘다. onEach(끝난 개수)로 진행률 표시
export async function mapLimit(items, limit, fn, onEach, signal) {
  const out = new Array(items.length);
  let next = 0, done = 0;
  const worker = async () => {
    while (next < items.length) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { if (e?.name === 'AbortError') throw e; out[i] = null; }
      done += 1; onEach?.(done);
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
  return out;
}
