// QR helpers for the Launch Kit. `qrcode` is the qrcode-generator factory
// (window.qrcode in the browser, the npm package in tests).
export function qrMatrix(qrcode, text, level = "M") {
  const qr = qrcode(0, level);
  qr.addData(String(text));
  qr.make();
  const n = qr.getModuleCount();
  const m = [];
  for (let r = 0; r < n; r++) { const row = []; for (let c = 0; c < n; c++) row.push(qr.isDark(r, c)); m.push(row); }
  return m;
}

export function qrSvg(matrix, size = 160, quiet = 4) {
  const n = matrix.length, total = n + quiet * 2;
  let d = "";
  matrix.forEach((row, r) => row.forEach((on, c) => { if (on) d += `M${c + quiet} ${r + quiet}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
